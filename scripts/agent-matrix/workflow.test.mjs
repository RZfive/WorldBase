import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { grade, tasks } from './tasks.mjs'

const all = tasks(['workflow'])
const samples = Object.fromEntries(all.map(t => [t.id, t]))

function run (t, task, text) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, data] of Object.entries(task.files)) writeFileSync(join(dir, name), data)
  writeFileSync(join(dir, task.output), text)
  return grade(task, dir)
}

test('the eight new projects can be selected individually and include only public inputs', () => {
  assert.equal(Object.keys(samples).length, 8)
  assert.equal(all.filter(t => t.domain === 'coding').length, 4)
  assert.deepEqual(tasks(Object.keys(samples)), all)
  for (const task of all) {
    assert.ok(Object.keys(task.files).length >= 2)
    if (task.domain === 'coding') {
      assert.deepEqual(Object.keys(task).sort(), ['domain', 'files', 'id', 'output', 'prompt'])
      assert.ok(!Object.values(task.files).join(' ').includes('def check(candidate)'))
    }
  }
})

test('office expectations reconcile exact IDs, edits, sequential dispatch, rounding and offsets', t => {
  for (const task of all.filter(t => t.domain === 'office')) {
    const body = task.output.endsWith('.json') ? JSON.stringify(task.expected) : task.expected
    assert.equal(run(t, task, body), 'pass')
    const wrong = body.replace(/\d/, digit => String((Number(digit) + 1) % 10))
    assert.equal(run(t, task, wrong), 'value')
  }
  const status = samples['brief-status']
  const chosen = new Map()
  for (const row of lines(status.files['changes.tsv'])) {
    const [day, code, quantity, state] = row.split('\t')
    if (state === 'final' && day <= '2026-12-02' && (!chosen.has(code) || chosen.get(code).day < day)) {
      chosen.set(code, { day, qty: Number(quantity) })
    }
  }
  const displayed = lines(status.files['teams.csv']).map(row => row.split(','))
    .filter(([code]) => chosen.has(code))
    .map(([code, name]) => '- ' + name + '：' + chosen.get(code).qty)
  const total = [...chosen.values()].reduce((sum, row) => sum + row.qty, 0)
  assert.equal(status.expected, status.files['status.md'].replace(
    /区间 待确认[\s\S]+?(?=## 备注)/, ['区间 2026-12-02', '未处理 ' + total, ...displayed, ''].join('\n')))

  const queue = samples['brief-queue']
  const jobs = lines(queue.files['work.csv']).map(row => row.split(','))
  const done = new Set()
  const ready = new Set()
  const days = lines(queue.files['slots.csv']).map(row => {
    const [day, hours] = row.split(',')
    ready.add(day)
    let free = Number(hours)
    const taken = []
    for (const [id, earliest, size] of [...jobs].sort((a, b) => a[3] - b[3])) {
      if (ready.has(earliest) && !done.has(id) && size <= free) {
        free -= size
        done.add(id)
        taken.push(id)
      }
    }
    return [day, taken, free]
  })
  assert.deepEqual(queue.expected, { days, waiting: jobs.map(j => j[0]).filter(id => !done.has(id)) })

  const transfers = samples['brief-settlement']
  const rates = JSON.parse(transfers.files['rates.json'])
  const voided = new Set(JSON.parse(transfers.files['void.json']))
  const totals = lines(transfers.files['open.tsv']).map(row => {
    const [acct, opening] = row.split('\t')
    let amount = Number(opening)
    let count = 0
    for (const line of lines(transfers.files['postings.csv'])) {
      const [minor, currency, account, ...parts] = line.split(',').reverse()
      const ref = parts.reverse().join(',').replaceAll('"', '')
      if (acct !== account || voided.has(ref)) continue
      const [p, q] = rates[currency]
      amount += Math.sign(minor) * Math.floor((2 * Math.abs(minor) * p + q) / (q * 2))
      count++
    }
    return [acct, count, amount]
  })
  assert.deepEqual(transfers.expected, totals)

  const events = samples['brief-intervals']
  const regions = JSON.parse(events.files['maintenance.json'])
  const start = Date.parse('2026-08-01T00:00Z')
  for (const [region, planned] of Object.entries(regions)) {
    const covered = new Set()
    for (const line of lines(events.files['incidents.csv'])) {
      const [key, from, to, state] = line.split(',')
      if (key !== region || state !== 'valid') continue
      for (let i = 0; i < 60; i++) {
        const at = start + i * 60000
        if (at >= Date.parse(from) && at < Date.parse(to)) covered.add(i)
      }
    }
    for (const [lo, hi] of planned) for (let i = lo; i < hi; i++) covered.delete(i)
    assert.equal(events.expected[region], covered.size)
  }
})

function lines (s) { return s.trim().split('\n').slice(1) }

const sandbox = { skip: process.platform !== 'darwin' && 'candidate grading needs macOS Seatbelt' }

test('worker reference preserves exception identity, iterator laziness and delay units', sandbox, t => {
  const task = samples['project-retry']
  const source = `def deliver(send, delays_ms, pause):
    backoff = iter(delays_ms)
    while True:
        try:
            return send()
        except (TimeoutError, ConnectionError):
            delay = next(backoff, None)
            if delay is None:
                raise
        pause(max(0, min(2000, delay)) / 1000)
`
  assert.equal(run(t, task, source), 'pass')
  for (const wrong of [task.files['worker.py'], source.replace('/ 1000', ''), source.replace('iter(delays_ms)', 'iter(list(delays_ms))'),
    source.replace('ConnectionError', 'ValueError'), source.replace('raise', 'raise TimeoutError()')]) {
    assert.equal(run(t, task, wrong), 'tests')
  }
})

test('reader reference checks splits, eager reads, line numbers and input types', sandbox, t => {
  const task = samples['project-stream']
  const source = String.raw`import json
def records(chunks):
    data = bytearray()
    def parse(raw, i):
        try:
            text = raw.decode('utf-8')
            if not text.strip():
                return None
            record = json.loads(text)
            if not isinstance(record, dict):
                raise ValueError
            return record
        except ValueError:
            raise ValueError('line %d' % i)
    i = 1
    for chunk in chunks:
        for byte in chunk:
            if byte != 10:
                data.append(byte)
                continue
            obj = parse(data, i)
            if obj is not None:
                yield obj
            data.clear()
            i += 1
    if data:
        obj = parse(data, i)
        if obj is not None:
            yield obj
`
  assert.equal(run(t, task, source), 'pass')
  for (const wrong of [task.files['reader.py'], source.replace('i = 1', 'i = 0'), source.replace('in chunks:', 'in list(chunks):'),
    source.replace('not isinstance(record, dict)', 'False')]) assert.equal(run(t, task, wrong), 'tests')
})

test('SQLite latest-state report handles duplicate amounts, cutoff, ties and empty teams', sandbox, t => {
  const task = samples['project-latest']
  const query = `WITH last AS (
    SELECT *, row_number() OVER (PARTITION BY invoice_id ORDER BY at DESC, seq DESC) pos
    FROM event WHERE at <= 100
  ), paid AS (
    SELECT invoice.* FROM invoice JOIN last ON invoice.id=last.invoice_id
    WHERE pos=1 AND state='paid'
  )
  SELECT team.id,COUNT(paid.id),COALESCE(SUM(cents),0) FROM team
  LEFT JOIN paid ON team.id=paid.team_id GROUP BY team.id ORDER BY team.id;`
  assert.equal(run(t, task, query), 'pass')
  for (const wrong of [query.replace('<=', '<'), query.replace('seq DESC', 'seq ASC'),
    query.replace('SUM(cents)', 'SUM(DISTINCT cents)'), query.replace('LEFT JOIN', 'JOIN'),
    query + ' SELECT 2', 'SELECT * FROM team', 'DELETE FROM team']) {
    assert.equal(run(t, task, wrong), 'tests')
  }
})

test('SQLite coverage report counts overlaps once and includes zeroes', sandbox, t => {
  const task = samples['project-coverage']
  const query = `WITH RECURSIVE minutes(m) AS (
    SELECT 60 UNION ALL SELECT m+1 FROM minutes WHERE m < 179
  )
  SELECT id, (SELECT count(*) FROM minutes WHERE EXISTS
    (SELECT 1 FROM duty WHERE staff_id=staff.id AND start_min<=m AND end_min>m))
    FROM staff ORDER BY id`
  assert.equal(run(t, task, query), 'pass')
  assert.equal(run(t, task, query.replace('end_min>m', 'end_min>=m')), 'tests')
  assert.equal(run(t, task, query.replace('m < 179', 'm < 178')), 'tests')
})
