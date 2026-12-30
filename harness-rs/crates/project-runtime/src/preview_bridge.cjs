// This adapter and its child both run INSIDE the sandbox. The only route to
// the host is framed stdio. Neither end accepts an address from the other.
'use strict';
const net = require('node:net');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const [program, ...args] = JSON.parse(process.argv[1]);
const port = Number(process.env.PORT);
const OPEN = 1, DATA = 2, END = 3, CLOSE = 4, READY = 5, LOG = 6;
const sockets = new Map();

// Windows ProcessContainer does not have a private TCP loopback namespace.
// Redirect only the assigned Node listener to a fresh local pipe. Never
// enable unrestricted access to host loopback, even for non-Node backends.
function redirectListener(pipe, port) {
    const { Server } = require('node:net');
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
        const options = args[0];
        const selected = typeof options === 'object' ? options?.port : options;
        if (Number(selected) !== port) return listen.apply(this, args);
        const callback = args[args.length - 1];
        this.address = () => ({ address: '127.0.0.1', family: 'IPv4', port });
        return typeof callback === 'function'
            ? listen.call(this, pipe, callback)
            : listen.call(this, pipe);
    };
}

function privateEndpoint() {
    // Linux Bubblewrap owns a private network namespace, including its lo.
    if (process.argv[2] === 'tcp') return { host: '127.0.0.1', port };
    const scratch = require('node:os').tmpdir();
    const pipe = process.platform === 'win32'
        ? '\\\\.\\pipe\\LOCAL\\wb-' + require('node:crypto').randomUUID()
        : path.join(scratch, 'wb.sock');
    const hook = path.join(scratch, 'wb-listener.cjs');
    fs.writeFileSync(hook, '(' + redirectListener + ')(' + JSON.stringify(pipe) + ',' + port + ')',
        { flag: 'wx', mode: 0o600 });
    // Preserve the managed SQLite adapter, when present. The sandbox launcher
    // has already removed all inherited NODE_OPTIONS before starting us.
    process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--require=' + JSON.stringify(hook)].filter(Boolean).join(' ');
    return { path: pipe };
}
const target = privateEndpoint();
const shell = process.platform === 'win32' && program === 'cmd';
const child = spawn(shell ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : program,
    shell ? ['/D', '/S', '/C', '"' + args[1] + '"'] : args,
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, windowsVerbatimArguments: shell });

function fatal(error) {
    console.error('Isolated preview failed:', error.message);
    child.kill();
    process.exit(1);
}
child.on('error', fatal);
child.on('exit', code => process.exit(code ?? 1));
process.stdout.on('error', fatal);
process.stdin.on('end', () => { child.kill(); process.exit(0); });

// One frame consists of type, big-endian stream ID and payload length, then
// the raw payload. Keep at most one pending data chunk per source on stdout.
function emit(type, id, value = Buffer.alloc(0)) {
    const header = Buffer.alloc(9);
    header[0] = type;
    header.writeUInt32BE(id, 1);
    header.writeUInt32BE(value.length, 5);
    return process.stdout.write(Buffer.concat([header, value]));
}
function forward(stream, type, id) {
    stream.on('data', chunk => {
        let blocked = false;
        for (let i = 0; i < chunk.length; i += 65536) {
            if (!emit(type, id, chunk.subarray(i, i + 65536))) blocked = true;
        }
        if (blocked) {
            stream.pause();
            process.stdout.once('drain', () => stream.resume());
        }
    });
}
forward(child.stdout, LOG, 0);
process.stdout.setMaxListeners(64);

function probe() {
    let connected = false;
    const socket = net.connect(target, () => {
        connected = true;
        socket.destroy();
        emit(READY, 0);
    });
    socket.once('error', () => { if (!connected) setTimeout(probe, 100); });
}
probe();

async function receive() {
    let buffer = Buffer.alloc(0);
    for await (const chunk of process.stdin) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 9) {
            const type = buffer[0], id = buffer.readUInt32BE(1), size = buffer.readUInt32BE(5);
            if (size > 65536) throw Error('Invalid preview frame size');
            if (buffer.length < 9 + size) break;
            const body = buffer.subarray(9, 9 + size);
            buffer = buffer.subarray(9 + size);
            const socket = sockets.get(id);
            if (type === OPEN) {
                const stream = net.connect(target);
                sockets.set(id, stream);
                forward(stream, DATA, id);
                stream.on('error', () => stream.destroy());
                stream.once('close', () => {
                    sockets.delete(id);
                    emit(CLOSE, id);
                });
            } else if (socket && type === DATA) {
                await new Promise(resolve => {
                    const timer = setTimeout(() => socket.destroy(), 10000);
                    socket.write(body, () => { clearTimeout(timer); resolve(); });
                });
            } else if (socket && type === END) {
                socket.end();
            } else if (socket && type === CLOSE) {
                socket.destroy();
            }
        }
    }
}
receive().catch(fatal);
