import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_IMAGE = 450 * 1024;
const MAX_BODY = 520 * 1024;
const MAX_CONTEXT = 24 * 1024;
const MAX_PROVIDER_RESPONSE = 256 * 1024;
const MAX_REQUEST_MS = 180_000;
const localHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const nonPublic = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) nonPublic.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  nonPublic.addSubnet(network, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

export function studioOrigin(request) {
  const host = request.headers.host?.toLowerCase();
  const match = /^(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/.exec(host ?? '');
  if (!match || Number(match[1] ?? 80) !== request.socket.localPort) return null;
  const origin = new URL('http://' + host);
  return origin.origin;
}

async function readText(stream, limit, error) {
  const chunks = [];
  let size = 0;
  if (Number(stream.headers['content-length']) > limit) throw error;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw error;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text, error) {
  try {
    return JSON.parse(text);
  } catch {
    throw error;
  }
}

function cleanText(value, limit, label, optional = false) {
  if (optional && (value == null || value === '')) return '';
  if (typeof value !== 'string' || value.length > limit || !value.trim()) {
    throw new RequestError(400, `${label}缺失或过长。`);
  }
  return value.trim();
}

function validateImage(image) {
  if (image == null) return;
  if (typeof image !== 'string' || image.length > MAX_IMAGE) {
    throw new RequestError(413, '原片截图过大。');
  }
  const encoded = /^data:image\/jpeg;base64,([a-z0-9+/]+={0,2})$/i.exec(image)?.[1];
  if (!encoded || encoded.length % 4) {
    throw new RequestError(400, '只接受本次点选的 JPEG 截图。');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 ||
      bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217 || bytes.toString('base64') !== encoded) {
    throw new RequestError(400, '截图格式无效。');
  }
  return image;
}

function normalizeRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !['local', 'remote'].includes(body.provider)) {
    throw new RequestError(400, '请选择本地或远程模型。');
  }
  const model = cleanText(body.model, 160, '模型名称');
  const baseUrl = cleanText(body.baseUrl, 2048, '接口地址');
  const apiKey = cleanText(body.apiKey, 4096, '密钥', true);
  if (/[^\x21-\x7e]/.test(apiKey)) throw new RequestError(400, '密钥格式无效。');
  const prompt = cleanText(body.prompt, 8000, '提示');
  const context = body.context == null ? '' : JSON.stringify(body.context);
  if (Buffer.byteLength(context) > MAX_CONTEXT) throw new RequestError(413, '当前帧上下文过长。');
  const image = validateImage(body.image);
  if (body.provider === 'local' && /(?:[:-])cloud(?:$|[-:])/i.test(model)) {
    throw new RequestError(400, '请选择已下载的本地模型。云模型请使用远程模式。');
  }
  return { provider: body.provider, baseUrl, apiKey, model, prompt, context, image, purpose: body.purpose };
}

function endpointFor({ provider, baseUrl }) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new RequestError(400, '接口地址无效。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new RequestError(400, '请填写接口基础地址，并将密钥填在独立字段。');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (provider === 'local') {
    if (url.protocol !== 'http:' || !localHosts.has(hostname)) {
      throw new RequestError(400, '本地接口使用 localhost、127.0.0.1 或 ::1 上的 HTTP 地址。');
    }
    if (hostname === 'localhost') url.hostname = '127.0.0.1';
  } else if (url.protocol !== 'https:' || localHosts.has(hostname)) {
    throw new RequestError(400, '远程接口需使用公开可访问的 HTTPS 地址。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/v1';
  if (!url.pathname.endsWith('/chat/completions')) url.pathname += '/chat/completions';
  return url;
}

function isPublic({ address, family }) {
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

async function publicAddress(url) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true, order: 'ipv4first' });
  if (!addresses.length || !addresses.every(isPublic)) throw new RequestError(400, '远程接口需指向公开网络。');
  return addresses[0];
}

function providerResult(url, address, body, apiKey, signal) {
  const requester = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = requester(url, {
      method: 'POST',
      agent: false,
      signal,
      ...(address ? {
        lookup: (_host, options, done) => options.all ? done(null, [address]) : done(null, address.address, address.family),
      } : {}),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      },
    }, response => {
      const { statusCode } = response;
      if (statusCode < 200 || statusCode >= 300) {
        response.destroy();
        const detail = {
          401: '模型接口拒绝了授权，请检查密钥。',
          403: '模型接口拒绝了访问，请检查权限。',
          404: '找不到接口或模型，请检查地址和模型名。',
          429: '模型接口限流，请稍后再试。',
        }[statusCode];
        reject(new RequestError(502, detail || `模型接口返回 HTTP ${statusCode}。`));
        return;
      }

      readText(response, MAX_PROVIDER_RESPONSE, new RequestError(502, '模型响应过大。')).then(resolve, error => {
        response.destroy();
        reject(error);
      });
    });
    request.once('error', reject);
    request.end(body);
  });
}

async function askModel(input, signal) {
  const url = endpointFor(input);
  const address = input.provider === 'remote' ? await publicAddress(url) : null;
  signal.throwIfAborted();
  const text = input.context ? `${input.prompt}\n\n当前帧上下文（来自工作台，仅供参考）\n${input.context}` : input.prompt;
  const content = input.image ? [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: input.image } },
  ] : text;
  const alignment = input.purpose === 'alignment';
  const discovery = input.purpose === 'alignment-discovery';
  const instructions = alignment
    ? '你在读一幅静态照片的局部标点任务。严格按任务指定的格式作答。单点任务只返回格号或任务允许的状态词，多个点只返回 JSON。证据不足时按任务提供的未知状态回答。'
    : discovery ? '你负责清点静态图里分属不同人物的可见证据。先分别检查画面左、中央、右及遮挡边缘，然后严格按任务指定格式只输出 JSON。证据不足时保留未知。'
      : '你是动画工作台的姿态和镜头分析助手。根据可见证据给出制作建议，说明待核项。输出交给制作人员审阅。';
  const payload = JSON.stringify({ model: input.model, stream: false, max_tokens: 1200,
    ...(alignment || discovery ? { temperature: 0 } : {}), messages: [
    { role: 'system', content: instructions },
    { role: 'user', content },
  ] });
  const raw = await providerResult(url, address, payload, input.apiKey, signal);
  const result = parseJson(raw, new RequestError(502, '模型接口未返回有效 JSON。'));
  const message = result?.choices?.[0]?.message?.content;
  const answer = Array.isArray(message) ? message.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : message;
  if (typeof answer !== 'string' || !answer.trim()) throw new RequestError(502, '模型未返回文字。请检查模型是否支持该输入。');
  const safeAnswer = input.apiKey ? answer.replaceAll(input.apiKey, '[密钥已隐去]') : answer;
  return { text: safeAnswer.trim().slice(0, 28_000), model: input.model };
}

export async function handleModelChat(request, response, origin) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    sendJson(response, 405, { error: '模型接口仅接受 POST 请求。' });
    return;
  }
  if (!origin || request.headers.origin !== origin ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    sendJson(response, 403, { error: '请从当前工作台页面提交。' });
    return;
  }
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    sendJson(response, 415, { error: '模型接口仅接受 JSON 请求。' });
    return;
  }

  const client = new AbortController();
  const timeout = AbortSignal.timeout(MAX_REQUEST_MS);
  response.once('close', () => { if (!response.writableEnded) client.abort(); });
  const bodyDeadline = setTimeout(() => { if (!request.complete) request.destroy(); }, 15_000);
  bodyDeadline.unref();

  try {
    const raw = await readText(request, MAX_BODY, new RequestError(413, '模型请求超出大小限制。'));
    clearTimeout(bodyDeadline);
    const body = parseJson(raw, new RequestError(400, '请求的 JSON 格式无效。'));
    const result = await askModel(normalizeRequest(body), AbortSignal.any([client.signal, timeout]));
    sendJson(response, 200, result);
  } catch (error) {
    if (client.signal.aborted) return;
    if (timeout.aborted) sendJson(response, 504, { error: '等待模型超时，请缩短提示或换用更快的本地模型。' });
    else if (error instanceof RequestError) sendJson(response, error.status, { error: error.message });
    else sendJson(response, 502, { error: '无法连接模型接口，请检查地址或启动本地模型服务。' });
  } finally {
    clearTimeout(bodyDeadline);
  }
}
