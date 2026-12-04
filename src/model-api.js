export const localGemmaDefaults = Object.freeze({
  provider: 'local',
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'gemma4-vision',
});

export async function requestModelAdvice(settings, prompt, context, { signal, image, purpose } = {}) {
  if (location.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(location.hostname)) {
    throw new Error('请用 npm start 启动工作台，再从 localhost 或 127.0.0.1 打开。');
  }

  const { provider, baseUrl, model, apiKey } = settings;
  let response;
  try {
    response = await fetch('/api/model/chat', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, baseUrl, model, apiKey, prompt, context, image, purpose }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('未连接到本机工作台服务。');
  }

  if (!response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('当前工作台服务没有模型接口，请重启 npm start。');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '模型请求失败。');
  return result;
}
