import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import test, { after } from 'node:test'
import './register-ts-hooks.mjs'
import { ImGatewayService } from '../src/main/im/im-gateway-service.ts'
import { t } from '../src/main/i18n/main-i18n.ts'

// No request leaves these tests: what the gateway sends to a platform is
// answered here, and anything else is a failure.
const fetched = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, options) => {
  const target = String(url)
  fetched.push({ target, body: options?.body ? JSON.parse(String(options.body)) : null })
  const json = payload => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  if (target === 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal') {
    return json({ tenant_access_token: 'tenant-token' })
  }
  if (target.startsWith('https://open.feishu.cn/open-apis/im/v1/messages/')) return json({ code: 0, data: {} })
  if (target.startsWith('https://api.telegram.org/')) return json({ ok: true })
  throw new Error(`a request was about to leave the test: ${target}`)
}
after(() => { globalThis.fetch = realFetch })

const TIMESTAMP = '1700000000'
const NONCE = 'nonce'
const TOKEN = 'wechat-token'
const ENCODING_AES_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64').replace(/=+$/, '')
const FEISHU_ENCRYPT_KEY = 'feishu-encrypt-key'
const SLACK_SECRET = 'slack-signing-secret'

function signWeChat (token, timestamp, nonce) {
  return createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex')
}

function signWeChatEncrypted (token, timestamp, nonce, encrypted) {
  return createHash('sha1').update([token, timestamp, nonce, encrypted].sort().join('')).digest('hex')
}

function getWeChatAesKey (encodingAesKey) {
  const normalized = encodingAesKey.length === 43 ? `${encodingAesKey}=` : encodingAesKey
  const key = Buffer.from(normalized, 'base64')
  assert.equal(key.length, 32, 'the test EncodingAESKey should decode to 32 bytes')
  return key
}

function pkcs7Pad (buffer, blockSize = 32) {
  const remainder = buffer.length % blockSize
  const pad = remainder === 0 ? blockSize : blockSize - remainder
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)])
}

function encryptWeChatPayload (encodingAesKey, receiveId, text) {
  const aesKey = getWeChatAesKey(encodingAesKey)
  const message = Buffer.from(text, 'utf-8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(message.length, 0)
  const plain = pkcs7Pad(Buffer.concat([Buffer.alloc(16, 7), length, message, Buffer.from(receiveId, 'utf-8')]))
  const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64')
}

function decryptWeChatPayload (encodingAesKey, encrypted) {
  const aesKey = getWeChatAesKey(encodingAesKey)
  const decipher = createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()])
  const pad = decrypted[decrypted.length - 1]
  const unpadded = decrypted.subarray(0, decrypted.length - pad)
  const messageLength = unpadded.readUInt32BE(16)
  return unpadded.subarray(20, 20 + messageLength).toString('utf-8')
}

function encryptFeishuBody (encryptKey, payload) {
  const aesKey = createHash('sha256').update(encryptKey).digest()
  const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
  return Buffer.concat([cipher.update(JSON.stringify(payload), 'utf-8'), cipher.final()]).toString('base64')
}

function signFeishu (encryptKey, timestamp, nonce, rawBody) {
  return createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${rawBody}`).digest('hex')
}

function signSlack (secret, timestamp, rawBody) {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`
}

function parseXmlTag (xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tagName}>|<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i'))
  return (match?.[1] || match?.[2] || '').trim()
}

function wechatXml (to, content, msgId) {
  return [
    '<xml>',
    `<ToUserName><![CDATA[${to}]]></ToUserName>`,
    '<FromUserName><![CDATA[user-openid]]></FromUserName>',
    '<CreateTime>1700000000</CreateTime>',
    '<MsgType><![CDATA[text]]></MsgType>',
    `<Content><![CDATA[${content}]]></Content>`,
    `<MsgId>${msgId}</MsgId>`,
    '</xml>'
  ].join('')
}

/**
 * One request as the harness hands it over (`lanApi.im.handle`); this is
 * `forward` in `harness-rs/crates/lan-api/src/routes/im.rs`.
 */
function inbound (route, connectorType, bindingId, { method = 'POST', query = {}, search = '', headers = {}, body = {}, rawBody } = {}) {
  const request = { route, method, query, search, headers, body }
  if (connectorType !== undefined) request.connectorType = connectorType
  // `bindingId` is left out when the path named none, as the harness leaves it out.
  if (bindingId) request.bindingId = bindingId
  // The body as it came on the wire, base64-encoded: JSON is no way to carry bytes.
  if (rawBody) request.rawBody = Buffer.from(rawBody).toString('base64')
  return request
}

function makeBinding (overrides) {
  const now = new Date().toISOString()
  return {
    id: 'binding_custom',
    connectorType: 'custom',
    externalChannelId: 'room-1',
    autoReply: true,
    requireApprovalForRiskyTools: true,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

const BINDINGS = [
  makeBinding({ id: 'binding_custom', connectorType: 'custom', externalChannelId: 'room-1', incomingSecret: 'secret' }),
  makeBinding({ id: 'binding_feishu', connectorType: 'feishu', externalChannelId: 'oc_chat', verificationToken: 'verify-token', encryptKey: FEISHU_ENCRYPT_KEY, appId: 'cli_a', appSecret: 'feishu-secret' }),
  makeBinding({ id: 'binding_wechat', connectorType: 'wechat', externalChannelId: 'gh_app', verificationToken: TOKEN }),
  makeBinding({ id: 'binding_wechat_off', connectorType: 'wechat', externalChannelId: 'gh_off', verificationToken: TOKEN, autoReply: false }),
  makeBinding({ id: 'binding_wechat_encrypted', connectorType: 'wechat', externalChannelId: 'gh_encrypt', verificationToken: TOKEN, encryptKey: ENCODING_AES_KEY, appId: 'gh_encrypt' }),
  makeBinding({ id: 'binding_wecom', connectorType: 'wecom', externalChannelId: 'corp_id', verificationToken: TOKEN, encryptKey: ENCODING_AES_KEY, appId: 'corp_id' }),
  makeBinding({ id: 'binding_slack', connectorType: 'slack', externalChannelId: 'C123', incomingSecret: SLACK_SECRET }),
  makeBinding({ id: 'binding_telegram', connectorType: 'telegram', externalChannelId: 'TG123', incomingSecret: 'telegram-secret', appSecret: 'telegram-token' })
]

function makeStore (bindings) {
  const entries = new Map(bindings.map(binding => [binding.id, binding]))
  return {
    get: id => entries.get(id) || null,
    findForEvent: (connectorType, channelId, threadId, bindingId) => {
      const candidates = [...entries.values()]
        .filter(binding => binding.connectorType === connectorType)
        .filter(binding => !bindingId || binding.id === bindingId)
      return candidates.find(binding => {
        if (binding.externalChannelId && binding.externalChannelId !== channelId) return false
        if (threadId && binding.externalThreadId && binding.externalThreadId !== threadId) return false
        return true
      }) || candidates.find(binding => !binding.externalChannelId) || null
    }
  }
}

/** How many times the gateway asked for a reply. */
const generated = []

/** `null` for a message that says `stay quiet`: the generator had nothing to answer. */
function makeService (bindings = BINDINGS, generateReply = async (_binding, event) => (event.text === 'stay quiet' ? null : `echo:${event.text}`)) {
  return new ImGatewayService({
    bindingStore: makeStore(bindings),
    generateReply: async (binding, event) => {
      generated.push(event.text)
      return await generateReply(binding, event)
    }
  })
}

const service = makeService()

const PLAIN_SIGNATURE = signWeChat(TOKEN, TIMESTAMP, NONCE)

/** A WeChat message in the clear, signed as WeChat signs. */
function plainWechat (bindingId, content, msgId) {
  return inbound('webhook', 'wechat', bindingId, {
    query: { timestamp: TIMESTAMP, nonce: NONCE, signature: PLAIN_SIGNATURE },
    headers: { 'content-type': 'application/xml' },
    body: {},
    rawBody: wechatXml('gh_app', content, msgId)
  })
}

/** A WeChat or WeCom message in an envelope, signed over what is in the envelope. */
function encryptedMessage (connectorType, bindingId, receiveId, content, msgId) {
  const encrypted = encryptWeChatPayload(ENCODING_AES_KEY, receiveId, wechatXml(receiveId, content, msgId))
  return inbound('webhook', connectorType, bindingId, {
    query: { timestamp: TIMESTAMP, nonce: NONCE, msg_signature: signWeChatEncrypted(TOKEN, TIMESTAMP, NONCE, encrypted) },
    headers: { 'content-type': 'application/xml' },
    body: {},
    rawBody: `<xml><ToUserName><![CDATA[${receiveId}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`
  })
}

const SUCCESS = { status: 200, body: 'success', contentType: 'text/plain; charset=utf-8' }
const REFUSED = { status: 401, body: { error: 'Invalid IM webhook signature or secret' } }

test('health is answered as it always was, for GET and for HEAD', async () => {
  const expected = { status: 200, body: { ok: true, service: 'im-gateway' } }
  assert.deepEqual(await service.handleInbound(inbound('health', undefined, undefined, { method: 'GET' })), expected)
  assert.deepEqual(await service.handleInbound(inbound('health', undefined, undefined, { method: 'HEAD' })), expected)
})

test('a connector that is not one is refused with 404, before anything is read of the request', async () => {
  const expected = { status: 404, body: { error: 'Unknown IM connector' } }
  generated.length = 0
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'ms-teams')), expected)
  assert.deepEqual(await service.handleInbound(inbound('webhook', undefined, 'binding_custom')), expected)
  assert.deepEqual(generated, [])
})

test('Slack and Feishu URL verification get their challenge back', async () => {
  generated.length = 0
  const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'ok-slack' })
  const slackTimestamp = '1700000003'
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', {
    headers: {
      'x-slack-request-timestamp': slackTimestamp,
      'x-slack-signature': signSlack(SLACK_SECRET, slackTimestamp, slackBody)
    },
    body: JSON.parse(slackBody),
    rawBody: slackBody
  })), { status: 200, body: { challenge: 'ok-slack' } })

  assert.deepEqual(await service.handleInbound(inbound('webhook', 'feishu', 'binding_feishu', {
    body: { type: 'url_verification', token: 'verify-token', challenge: 'ok-feishu' }
  })), { status: 200, body: { challenge: 'ok-feishu' } })
  // Nothing is run for a URL check: there is no message to answer.
  assert.deepEqual(generated, [])
})

test('a request whose signature or secret is wrong is refused with 401', async () => {
  // The shared secret of a custom connector.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'custom', 'binding_custom', {
    headers: { 'x-the-world-im-secret': 'not-the-secret' },
    body: { channelId: 'room-1', senderId: 'user-1', text: 'hello custom' }
  })), REFUSED)

  // A WeChat message signed over other words. No binding in the path, so the
  // binding is found by the message and the signature checked against it.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'wechat', undefined, {
    query: { timestamp: TIMESTAMP, nonce: NONCE, signature: signWeChat(TOKEN, TIMESTAMP, 'another-nonce') },
    headers: { 'content-type': 'application/xml' },
    body: {},
    rawBody: wechatXml('gh_app', 'hello wechat', '10001')
  })), REFUSED)

  // Telegram, whose secret travels in a header of its own.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'telegram', 'binding_telegram', {
    headers: { 'x-telegram-bot-api-secret-token': 'another-secret' },
    body: { message: { message_id: 30001, date: 1700000000, text: 'hello telegram', chat: { id: 'TG123' }, from: { id: 'TU123' } } }
  })), REFUSED)

  // The WeChat URL check, which answers in plain words and no content type of its own.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'wechat', 'binding_wechat', {
    method: 'GET',
    query: { timestamp: TIMESTAMP, nonce: NONCE, signature: 'not-a-signature', echostr: 'ok-wechat' }
  })), { status: 401, body: 'invalid signature' })
})

test('WeChat and WeCom answer a plain "success" when there is nothing to reply with', async () => {
  generated.length = 0
  // autoReply is off for the binding.
  assert.deepEqual(await service.handleInbound(plainWechat('binding_wechat_off', 'hello quietly', '10010')), SUCCESS)
  assert.deepEqual(generated, [], 'the generator is not asked when the binding does not auto-reply')

  // The generator had nothing to say.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'wecom', 'binding_wecom', {
    headers: { 'content-type': 'application/json' },
    body: { text: 'stay quiet', channelId: 'corp_id' }
  })), SUCCESS)
  assert.deepEqual(generated, ['stay quiet'])

  // A message of WeChat's that carries no text at all is not answered either way.
  assert.deepEqual(await service.handleInbound(plainWechat('binding_wechat', '', '10011')), { status: 200, body: { ok: true, ignored: true } })
  assert.deepEqual(generated, ['stay quiet'])
})

test('a reply has the shape its platform expects', async () => {
  // Custom: the reply is the answer itself, JSON.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'custom', 'binding_custom', {
    headers: { 'x-the-world-im-secret': 'secret' },
    body: { channelId: 'room-1', senderId: 'user-1', text: 'hello custom' }
  })), { status: 200, body: { ok: true, accepted: true, delivered: false, reply: 'echo:hello custom' } })

  // OpenClaw is the custom connector under a route of its own, and the harness
  // need not say which connector it is.
  assert.deepEqual(await service.handleInbound(inbound('openclaw', undefined, 'binding_custom', {
    body: { chat_id: 'room-1', user_id: 'user-2', message: { text: 'hello openclaw' }, secret: 'secret' }
  })), { status: 200, body: { ok: true, accepted: true, delivered: false, reply: 'echo:hello openclaw' } })

  // WeChat, in the clear: the reply is an XML document.
  const wechat = await service.handleInbound(plainWechat('binding_wechat', 'hello wechat', '10001'))
  assert.equal(wechat.status, 200)
  assert.equal(wechat.contentType, 'application/xml; charset=utf-8')
  assert.equal(parseXmlTag(wechat.body, 'ToUserName'), 'user-openid')
  assert.equal(parseXmlTag(wechat.body, 'FromUserName'), 'gh_app')
  assert.equal(parseXmlTag(wechat.body, 'MsgType'), 'text')
  assert.equal(parseXmlTag(wechat.body, 'Content'), 'echo:hello wechat')

  // Slack: a binding with a signing secret only takes a signed request, and
  // answers with the reply itself.
  const slackMessage = JSON.stringify({ event: { text: 'hello slack', user: 'U123', channel: 'C123' } })
  const slackTimestamp = '1700000003'
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', {
    headers: {
      'x-slack-request-timestamp': slackTimestamp,
      'x-slack-signature': signSlack(SLACK_SECRET, slackTimestamp, slackMessage)
    },
    body: JSON.parse(slackMessage),
    rawBody: slackMessage
  })), { status: 200, body: { ok: true, accepted: true, delivered: false, reply: 'echo:hello slack' } })

  // Feishu and Telegram are answered through their APIs: the reply goes there.
  const feishuMessage = JSON.stringify({
    event: { sender: { sender_id: { open_id: 'ou_user' } }, message: { message_id: 'om_1', chat_id: 'oc_chat', content: JSON.stringify({ text: 'hello feishu' }) } }
  })
  fetched.length = 0
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'feishu', 'binding_feishu', {
    headers: {
      'x-lark-request-timestamp': TIMESTAMP,
      'x-lark-request-nonce': 'feishu-nonce',
      'x-lark-signature': signFeishu(FEISHU_ENCRYPT_KEY, TIMESTAMP, 'feishu-nonce', feishuMessage)
    },
    body: JSON.parse(feishuMessage),
    rawBody: feishuMessage
  })), { status: 200, body: { ok: true, accepted: true, delivered: true, reply: 'echo:hello feishu' } })
  assert.deepEqual(fetched.map(call => call.target), [
    'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    'https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply'
  ])
  assert.equal(fetched[1].body.content, JSON.stringify({ text: 'echo:hello feishu' }))

  fetched.length = 0
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'telegram', 'binding_telegram', {
    headers: { 'x-telegram-bot-api-secret-token': 'telegram-secret' },
    body: { message: { message_id: 30001, date: 1700000000, text: 'hello telegram', chat: { id: 'TG123' }, from: { id: 'TU123' } } }
  })), { status: 200, body: { ok: true, accepted: true, delivered: true, reply: 'echo:hello telegram' } })
  assert.deepEqual(fetched, [{
    target: 'https://api.telegram.org/bottelegram-token/sendMessage',
    body: { chat_id: 'TG123', text: 'echo:hello telegram' }
  }])
})

test('an encrypted message gets an encrypted reply, signed as WeChat checks signatures', async () => {
  for (const [connectorType, bindingId, receiveId] of [['wechat', 'binding_wechat_encrypted', 'gh_encrypt'], ['wecom', 'binding_wecom', 'corp_id']]) {
    const reply = await service.handleInbound(encryptedMessage(connectorType, bindingId, receiveId, `hello encrypted ${connectorType}`, '10002'))
    assert.equal(reply.status, 200)
    assert.equal(reply.contentType, 'application/xml; charset=utf-8')
    const encrypted = parseXmlTag(reply.body, 'Encrypt')
    assert.ok(encrypted, `${connectorType} reply carries an Encrypt tag`)
    assert.equal(
      parseXmlTag(reply.body, 'MsgSignature'),
      signWeChatEncrypted(TOKEN, parseXmlTag(reply.body, 'TimeStamp'), parseXmlTag(reply.body, 'Nonce'), encrypted)
    )
    const opened = decryptWeChatPayload(ENCODING_AES_KEY, encrypted)
    assert.equal(parseXmlTag(opened, 'ToUserName'), 'user-openid')
    assert.equal(parseXmlTag(opened, 'Content'), `echo:hello encrypted ${connectorType}`)
  }
})

test('the URL checks of WeChat and WeCom give back the echo, in the clear or from its envelope', async () => {
  const verify = (connectorType, bindingId, query) => inbound('webhook', connectorType, bindingId, { method: 'GET', query })
  const echo = { status: 200, body: 'ok-wechat', contentType: 'text/plain; charset=utf-8' }

  // WeChat in the clear.
  assert.deepEqual(await service.handleInbound(verify('wechat', 'binding_wechat', {
    timestamp: TIMESTAMP, nonce: NONCE, signature: PLAIN_SIGNATURE, echostr: 'ok-wechat'
  })), echo)

  // WeChat with the signature over the encrypted echo.
  const encryptedEcho = encryptWeChatPayload(ENCODING_AES_KEY, 'gh_encrypt', 'ok-wechat')
  assert.deepEqual(await service.handleInbound(verify('wechat', 'binding_wechat_encrypted', {
    timestamp: TIMESTAMP, nonce: NONCE, echostr: encryptedEcho,
    msg_signature: signWeChatEncrypted(TOKEN, TIMESTAMP, NONCE, encryptedEcho)
  })), echo)

  // WeCom, which only has the envelope. The query is given decoded, as the
  // harness hands it over.
  const wecomEcho = encryptWeChatPayload(ENCODING_AES_KEY, 'corp_id', 'ok-wecom')
  assert.deepEqual(await service.handleInbound(verify('wecom', 'binding_wecom', {
    timestamp: TIMESTAMP, nonce: NONCE, echostr: wecomEcho,
    msg_signature: signWeChatEncrypted(TOKEN, TIMESTAMP, NONCE, wecomEcho)
  })), { status: 200, body: 'ok-wecom', contentType: 'text/plain; charset=utf-8' })
})

test('a binding that is not there is a 404, in the words each case had', async () => {
  // The URL checks name their trouble in plain text, which the harness sends
  // as `text/html`: no content type of its own is given.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'wecom', 'binding-none', {
    method: 'GET',
    query: { timestamp: TIMESTAMP, nonce: NONCE, echostr: 'x', msg_signature: 'y' }
  })), { status: 404, body: 'missing binding' })
  // A WeChat URL check against a binding that is for another connector.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'wechat', 'binding_wecom', {
    method: 'GET',
    query: { timestamp: TIMESTAMP, nonce: NONCE, signature: PLAIN_SIGNATURE, echostr: 'x' }
  })), { status: 404, body: 'missing binding' })

  // A message no binding is for.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'custom', undefined, {
    body: { channelId: 'room-nobody', text: 'is anyone here' }
  })), { status: 404, body: { error: 'No matching IM binding' } })
  // The binding of the path is for another connector than the path says.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_custom', {
    body: { text: 'hello' }
  })), { status: 404, body: { error: 'No matching IM binding' } })
})

test('a failure inside the handling is a 500 that carries the reason', async () => {
  // Slack's URL check, signed with another secret than the binding has.
  const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'ok-slack' })
  const slackTimestamp = '1700000003'
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', {
    headers: {
      'x-slack-request-timestamp': slackTimestamp,
      'x-slack-signature': signSlack('another-secret', slackTimestamp, slackBody)
    },
    body: JSON.parse(slackBody),
    rawBody: slackBody
  })), { status: 500, body: { error: t('mainDialog.imSlackSignatureInvalid') } })

  // Feishu's URL check with another verification token than the binding has.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'feishu', 'binding_feishu', {
    body: { type: 'url_verification', token: 'another-token', challenge: 'x' }
  })), { status: 500, body: { error: t('mainDialog.imFeishuVerificationTokenMismatch') } })

  // A WeChat message signed with the wrong token, with its binding in the path.
  const wronglySigned = plainWechat('binding_wechat', 'hello wechat', '10001')
  wronglySigned.query.signature = signWeChat('another-token', TIMESTAMP, NONCE)
  assert.deepEqual(await service.handleInbound(wronglySigned), { status: 500, body: { error: t('mainDialog.imWeChatSignatureInvalid') } })

  // The generator itself failing.
  const failing = makeService(BINDINGS, async () => { throw new Error('the model is away') })
  assert.deepEqual(await failing.handleInbound(inbound('webhook', 'custom', 'binding_custom', {
    headers: { 'x-the-world-im-secret': 'secret' },
    body: { channelId: 'room-1', text: 'hello' }
  })), { status: 500, body: { error: 'the model is away' } })
})

test('the signature checks are made over the body as it came, which the harness sends base64-encoded', async () => {
  // Written so that it is not what the parsed body serializes back to: a
  // signature checked against `JSON.stringify(body)` would not be this one.
  const body = '{ "type" : "url_verification", "challenge" : "ok-slack" }'
  assert.notEqual(JSON.stringify(JSON.parse(body)), body)
  const timestamp = '1700000003'
  const headers = {
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': signSlack(SLACK_SECRET, timestamp, body)
  }
  const parsed = JSON.parse(body)
  const expected = { status: 200, body: { challenge: 'ok-slack' } }

  // As the harness sends it: `inbound` puts the body on the wire base64-encoded.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', {
    headers, body: parsed, rawBody: body
  })), expected)
  // And what that comes to on the wire, spelled out.
  assert.equal(Buffer.from(body).toString('base64'), 'eyAidHlwZSIgOiAidXJsX3ZlcmlmaWNhdGlvbiIsICJjaGFsbGVuZ2UiIDogIm9rLXNsYWNrIiB9')

  // The same parsed body with nothing behind it: there is no body to check
  // the signature against, and the re-serialized one is other words.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', { headers, body: parsed })), {
    status: 500, body: { error: t('mainDialog.imSlackSignatureInvalid') }
  })
  // A body on the wire that is not the one that was signed.
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'slack', 'binding_slack', {
    headers, body: parsed, rawBody: `${body} `
  })), { status: 500, body: { error: t('mainDialog.imSlackSignatureInvalid') } })

  // Feishu's encrypted callback is signed the same way, and is decrypted from
  // what was parsed while the signature is checked over what came.
  const payload = {
    schema: '2.0',
    event: {
      sender: { sender_id: { open_id: 'ou_user' } },
      message: { message_id: 'om_2', chat_id: 'oc_chat', content: JSON.stringify({ text: 'hello encrypted feishu' }) }
    }
  }
  const raw = ` { "encrypt": ${JSON.stringify(encryptFeishuBody(FEISHU_ENCRYPT_KEY, payload))}} `
  const feishuHeaders = {
    'x-lark-request-timestamp': TIMESTAMP,
    'x-lark-request-nonce': 'feishu-nonce',
    'x-lark-signature': signFeishu(FEISHU_ENCRYPT_KEY, TIMESTAMP, 'feishu-nonce', raw)
  }
  fetched.length = 0
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'feishu', 'binding_feishu', {
    headers: feishuHeaders, body: JSON.parse(raw), rawBody: raw
  })), { status: 200, body: { ok: true, accepted: true, delivered: true, reply: 'echo:hello encrypted feishu' } })
  assert.equal(fetched.at(-1)?.target, 'https://open.feishu.cn/open-apis/im/v1/messages/om_2/reply')
  assert.deepEqual(await service.handleInbound(inbound('webhook', 'feishu', 'binding_feishu', {
    headers: feishuHeaders, body: JSON.parse(raw), rawBody: raw.trim()
  })), { status: 500, body: { error: t('mainDialog.imFeishuSignatureInvalid') } })
})
