// Local Ollama chat streams newline-delimited JSON and lets us set a
// context window large enough for the few-shot examples and repair turns.
export async function* streamCompletion({ model, system, messages }) {
  const resp = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: system }, ...messages],
      stream: true,
      ...(model === 'muse-glimmer-1.5:latest' || model === 'muse-glimmer-1.5' ? { think: 'medium' } : {}),
      options: { num_ctx: 16384, num_predict: 8000 },
    }),
  }).catch(err => {
    throw new Error('could not reach local Ollama at 127.0.0.1:11434', { cause: err });
  });

  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Ollama API returned ${resp.status}: ${text.slice(0, 300)}`);
  }

  let buffer = '';
  for await (const text of resp.body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;

      const event = JSON.parse(line);
      if (event.error) throw new Error(event.error);
      if (event.message?.content) yield event.message.content;
      if (event.done_reason === 'length') {
        throw new Error('response was cut off by the token limit before it finished (max_tokens)');
      }
      if (event.done) return;
    }
  }
  throw new Error('Ollama stream ended before reporting completion');
}
