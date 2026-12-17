'use strict';

const { StringDecoder } = require('node:string_decoder');
const { randomUUID } = require('node:crypto');
const unsupported = type => { throw new Error(`Protocol conversion for this route does not support ${type}. Configure a native protocol route for the same model.`); };
const list = content => typeof content === 'string' ? [{ type: 'text', text: content }]
  : Array.isArray(content) ? content : content == null ? [] : [content];
const textOnly = content => list(content).map(b => b.type === 'text' ? b.text : unsupported(b.type)).join('\n');

function imageUrlPart(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'image_url') {
    const value = part.image_url;
    const url = typeof value === 'string' ? value : value?.url;
    if (typeof url !== 'string' || !url) return null;
    const detail = typeof value === 'object' ? value.detail : part.detail;
    return { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } };
  }
  if (part.type === 'input_image') {
    const value = part.image_url;
    const url = typeof value === 'string' ? value : value?.url;
    if (typeof url !== 'string' || !url) return null;
    const detail = part.detail || value?.detail;
    return { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } };
  }
  if (part.type === 'image') {
    const source = part.source;
    if (source?.type === 'base64' && source.data) {
      const mediaType = source.media_type || source.mediaType || part.mimeType || 'image/png';
      return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${source.data}` } };
    }
    if (source?.type === 'url' && source.url) return { type: 'image_url', image_url: { url: source.url } };
    if (typeof part.data === 'string' && part.data) {
      const mediaType = part.mimeType || part.media_type || 'image/png';
      return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${part.data}` } };
    }
  }
  return null;
}

function toOpenAIContent(content) {
  if (typeof content === 'string') return content;
  const parts = list(content).map(b => {
    if (!b || typeof b !== 'object') return unsupported(String(b));
    if (['text', 'input_text', 'output_text'].includes(b.type)) return { type: 'text', text: b.text || '' };
    if (b.type === 'refusal') return { type: 'text', text: b.refusal || '' };
    const image = imageUrlPart(b);
    if (image) return image;
    return unsupported(b.type);
  });
  return parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n') : parts;
}
function toAnthropicContent(content) {
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }]
    : Array.isArray(content) ? content
    : content == null ? []
    : typeof content === 'object' && typeof content.type === 'string' ? [content]
    : [{ type: 'text', text: JSON.stringify(content) }];
  return parts.map(b => {
    if (typeof b === 'string') return { type: 'text', text: b };
    if (!b || typeof b !== 'object') return { type: 'text', text: String(b ?? '') };
    if (['text', 'input_text', 'output_text'].includes(b.type)) return { type: 'text', text: b.text || '' };
    if (b.type === 'refusal') return { type: 'text', text: b.refusal || '' };
    if (b.type === 'image' && b.source && typeof b.source === 'object') {
      if ((b.source.type === 'base64' && b.source.data)
        || (b.source.type === 'url' && b.source.url) || b.source.type === 'file') {
        return { type: 'image', source: { ...b.source } };
      }
    }
    const image = imageUrlPart(b);
    if (image) {
      const url = image.image_url.url;
      const match = /^data:([^;]+);base64,(.*)$/s.exec(url);
      return { type: 'image', source: match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url } };
    }
    return unsupported(b.type);
  });
}
// OpenAI Chat Completions requires tool content to be text. Keep a textual
// trace in the tool message and deliver the actual image parts in a following
// user message. Unknown image shapes remain textual instead of being dropped.
function toolResultParts(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: content == null ? '' : JSON.stringify(content), images: [] };
  const images = [];
  const text = content.map(part => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return String(part ?? '');
    if (['text', 'input_text', 'output_text'].includes(part.type)) return part.text || '';
    if (['image', 'image_url', 'input_image'].includes(part.type)) {
      const image = imageUrlPart(part);
      if (image) images.push(image);
      return '[Image: attached]';
    }
    if (part.type === 'refusal') return part.refusal || '';
    return JSON.stringify(part);
  }).join('\n');
  return { text, images };
}

function contentWithImages(images, regular) {
  if (!images.length) return regular;
  const parts = regular == null ? []
    : typeof regular === 'string' ? (regular ? [{ type: 'text', text: regular }] : [])
    : regular;
  return [...images, ...parts];
}

function normalizeOpenAIMessages(messages) {
  const output = [];
  let pendingImages = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    output.push({ role: 'user', content: pendingImages });
    pendingImages = [];
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      const { text, images } = toolResultParts(message.content);
      message.content = text;
      if (images.length) pendingImages.push(...images);
      output.push(message);
      continue;
    }
    if (pendingImages.length) {
      if (message.role === 'user') {
        const content = message.content;
        if (Array.isArray(content)) message.content = [...pendingImages, ...content];
        else if (typeof content === 'string') message.content = content ? [...pendingImages, { type: 'text', text: content }] : [...pendingImages];
        else if (content == null) message.content = [...pendingImages];
        else message.content = [...pendingImages, { type: 'text', text: JSON.stringify(content) }];
        pendingImages = [];
      } else flushImages();
    }
    output.push(message);
  }
  flushImages();
  return output;
}

function anthropicToOpenAI(body) {
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: textOnly(body.system) });
  for (const m of body.messages || []) {
    if (m.role === 'assistant') {
      const blocks = list(m.content);
      const tools = blocks.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
      const reasoning = blocks.filter(b => b.type === 'thinking').map(b => b.thinking).join('');
      const content = toOpenAIContent(blocks.filter(b => !['tool_use', 'thinking'].includes(b.type)));
      messages.push({ role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(tools.length ? { tool_calls: tools } : {}) });
    } else {
      let pending = [], toolImages = [];
      const flush = () => {
        if (!pending.length && !toolImages.length) return;
        const regular = pending.length ? toOpenAIContent(pending) : null;
        const content = contentWithImages(toolImages, regular);
        if (content !== null && content !== undefined) messages.push({ role: m.role, content });
        pending = []; toolImages = [];
      };
      for (const b of list(m.content)) {
        if (b.type === 'tool_result') {
          if (pending.length) flush();
          const result = toolResultParts(b.content || '');
          let content = result.text;
          if (b.is_error) content = 'Tool error: ' + content;
          messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content });
          toolImages.push(...result.images);
        } else pending.push(b);
      }
      flush();
    }
  }
  const out = { model: body.model, messages, stream: !!body.stream };
  for (const k of ['max_tokens', 'temperature', 'top_p']) if (body[k] !== undefined) out[k] = body[k];
  if (body.stop_sequences) out.stop = body.stop_sequences;
  if (body.tools?.length) out.tools = body.tools.map(t => {
    if (!t.name || !t.input_schema) return unsupported(t.type || 'server tool');
    return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema } };
  });
  if (body.tool_choice) {
    const t = body.tool_choice;
    out.tool_choice = t.type === 'tool' ? { type: 'function', function: { name: t.name } } : t.type === 'any' ? 'required' : t.type;
    if (t.disable_parallel_tool_use !== undefined) out.parallel_tool_calls = !t.disable_parallel_tool_use;
  }
  if (body.thinking) out.thinking = { type: body.thinking.type === 'disabled' ? 'disabled' : 'enabled' };
  if (body.output_config?.effort) out.reasoning_effort = body.output_config.effort;
  if (body.output_config?.format?.type === 'json_schema') out.response_format = { type: 'json_schema', json_schema: { name: 'response', schema: body.output_config.format.schema } };
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

function openAIToAnthropic(body) {
  const out = { model: body.model, messages: [], max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 8192, stream: !!body.stream };
  const system = [];
  let pendingToolResults = [];
  const flushToolResults = () => {
    if (!pendingToolResults.length) return;
    out.messages.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };
  for (const m of body.messages || []) {
    if (['developer', 'system'].includes(m.role)) {
      flushToolResults();
      system.push(...toAnthropicContent(m.content));
      continue;
    }
    if (m.role === 'tool') {
      pendingToolResults.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: toAnthropicContent(m.content) });
      continue;
    }
    if (m.role === 'user' && pendingToolResults.length) {
      const content = [...pendingToolResults, ...toAnthropicContent(m.content)];
      pendingToolResults = [];
      out.messages.push({ role: 'user', content });
      continue;
    }
    flushToolResults();
    const content = toAnthropicContent(m.content);
    if (m.reasoning_content) content.unshift({ type: 'thinking', thinking: m.reasoning_content, signature: '' });
    for (const t of m.tool_calls || []) {
      if (t.type !== 'function') unsupported(t.type);
      content.push({ type: 'tool_use', id: t.id, name: t.function.name, input: JSON.parse(t.function.arguments || '{}') });
    }
    out.messages.push({ role: m.role, content });
  }
  flushToolResults();
  if (system.length) out.system = system;
  for (const k of ['temperature', 'top_p']) if (body[k] !== undefined) out[k] = body[k];
  if (body.stop) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.tools?.length) out.tools = body.tools.map(t => {
    if (t.type !== 'function') return unsupported(t.type);
    return { name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object', properties: {} } };
  });
  if (body.tool_choice) out.tool_choice = typeof body.tool_choice === 'string'
    ? { type: body.tool_choice === 'required' ? 'any' : body.tool_choice }
    : { type: 'tool', name: body.tool_choice.function.name };
  if (body.parallel_tool_calls === false) out.tool_choice = { ...(out.tool_choice || { type: 'auto' }), disable_parallel_tool_use: true };
  if (body.thinking) out.thinking = body.thinking;
  if (body.reasoning_effort) out.output_config = { effort: body.reasoning_effort };
  if (body.response_format && body.response_format.type !== 'text') unsupported('OpenAI response_format');
  if (body.n && body.n !== 1) unsupported('n > 1');
  return out;
}

function convertRequest(body, from, to) {
  if (from !== to) return from === 'anthropic' ? anthropicToOpenAI(body) : openAIToAnthropic(body);
  const result = structuredClone(body);
  if (to === 'openai') {
    for (const m of result.messages || []) if (m.role === 'developer') m.role = 'system';
    if (Array.isArray(result.messages)) result.messages = normalizeOpenAIMessages(result.messages);
    if (result.stream) result.stream_options = { ...result.stream_options, include_usage: true };
  }
  return result;
}

function openUsage(u = {}) {
  return { prompt_tokens: Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0),
    completion_tokens: Number(u.output_tokens || 0),
    prompt_tokens_details: { cached_tokens: Number(u.cache_read_input_tokens || 0) } };
}
function anthropicUsage(u = {}) {
  const cached = Number(u.prompt_tokens_details?.cached_tokens || 0);
  return { input_tokens: Math.max(0, Number(u.prompt_tokens || 0) - cached), output_tokens: Number(u.completion_tokens || 0), cache_read_input_tokens: cached };
}
const stopToA = reason => ({ tool_calls: 'tool_use', length: 'max_tokens', stop: 'end_turn', content_filter: 'refusal' }[reason] || 'end_turn');
const stopToO = reason => ({ tool_use: 'tool_calls', max_tokens: 'length' }[reason] || 'stop');
function convertResponse(body, from, to, model) {
  if (from === 'openai' ? !body?.choices?.[0]?.message || typeof body.choices[0].message !== 'object'
    : body?.role !== 'assistant' || !Array.isArray(body.content)) throw new Error("The provider returned an invalid model response");
  if (from === to) return { ...body, model };
  if (to === 'anthropic') {
    const choice = body.choices[0];
    const m = choice.message;
    const content = [];
    if (m.reasoning_content) content.push({ type: 'thinking', thinking: m.reasoning_content, signature: '' });
    if (m.content) content.push(...toAnthropicContent(m.content));
    for (const t of m.tool_calls || []) content.push({ type: 'tool_use', id: t.id, name: t.function.name, input: JSON.parse(t.function.arguments || '{}') });
    return { id: body.id || 'msg_' + randomUUID(), type: 'message', role: 'assistant', model, content, stop_reason: stopToA(choice.finish_reason), stop_sequence: null, usage: anthropicUsage(body.usage) };
  }
  const m = anthropicToOpenAI({ messages: [{ role: 'assistant', content: body.content }] }).messages[0];
  const usage = openUsage(body.usage);
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  return { id: body.id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: m, finish_reason: stopToO(body.stop_reason) }], usage };
}

// Parse frames across TCP/UTF-8 boundaries; never assume a chunk is a whole event.
// Implements the WHATWG event-stream line rules: CRLF, LF and a lone CR all end
// a line, comment lines are ignored, and an event is dispatched when a blank
// line arrives. At end() a complete final frame without its blank line is still
// accepted; truncated JSON is dropped instead of aborting the stream.
class SSEParser {
  constructor(onFrame, { log = () => {} } = {}) {
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.data = [];
    this.eventType = '';
    this.eventSize = 0;
    this.onFrame = onFrame;
    this.log = log;
  }
  feed(chunk) { this.buffer += this.decoder.write(chunk); this.drain(); }
  end() {
    this.buffer += this.decoder.end();
    this.drain(true);
    // Some providers end the stream immediately after the last data line
    // without the terminating blank line. Feed that unterminated line once;
    // complete JSON is accepted, truncated JSON is dropped silently.
    if (this.buffer) this.line(this.buffer);
    this.buffer = '';
    this.dispatch(true);
    this.data = [];
    this.eventType = '';
  }
  drain(final = false) {
    let index = 0;
    let lineStart = 0;
    while (index < this.buffer.length) {
      const character = this.buffer[index];
      if (character === '\n') {
        this.line(this.buffer.slice(lineStart, index));
        index += 1;
        lineStart = index;
        continue;
      }
      if (character === '\r') {
        // A trailing CR may be the first half of a CRLF split across chunks.
        if (index + 1 >= this.buffer.length && !final) break;
        this.line(this.buffer.slice(lineStart, index));
        index += !final && this.buffer[index + 1] === '\n' ? 2 : 1;
        lineStart = index;
        continue;
      }
      index += 1;
    }
    this.buffer = this.buffer.slice(lineStart);
    if (this.buffer.length > 16 * 1024 * 1024) throw new Error("SSE event exceeded the size limit");
  }
  line(line) {
    if (line === '') { this.dispatch(); return; }
    this.eventSize += line.length + 1;
    if (this.eventSize > 16 * 1024 * 1024) throw new Error('SSE event exceeded the size limit');
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventType = value;
    else if (field === 'data') this.data.push(value);
  }
  dispatch(tail = false) {
    const data = this.data;
    const event = this.eventType;
    this.data = [];
    this.eventType = '';
    this.eventSize = 0;
    if (!data.length) return;
    const value = data.join('\n');
    if (value === '[DONE]') { this.onFrame('[DONE]', event); return; }
    let parsed;
    try { parsed = JSON.parse(value); }
    catch (error) {
      // A malformed or truncated frame must not abort a healthy stream. An
      // explicit error frame carries its reason in plain text, so keep it
      // shaped like a normal error event for the router to report.
      if (event === 'error') {
        this.onFrame({ type: 'error', error: { message: value } }, event);
      } else if (!tail) {
        this.log('SSEParser: skipped an unreadable event: ' + error.message);
      }
      return;
    }
    if (parsed === null || typeof parsed !== 'object') {
      this.log('SSEParser: skipped a non-object event');
      return;
    }
    this.onFrame(parsed, event);
  }
}
const frame = (obj, event = '') => (event ? `event: ${event}\n` : '') + `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;

class StreamConverter {
  constructor(from, to, model, write) {
    Object.assign(this, { from, to, model, write, started: false, done: false, blocks: new Map(), usage: {}, finish: 'stop', id: 'msg_' + randomUUID() });
  }
  a(type, fields = {}) { this.write(frame({ type, ...fields }, type)); }
  o(delta, finish = null, usage) {
    this.write(frame({ id: this.id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: this.model,
      choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) }));
  }
  block(key, content) {
    if (!this.blocks.has(key)) {
      const index = this.blocks.size;
      this.blocks.set(key, index);
      this.a('content_block_start', { index, content_block: content });
    }
    return this.blocks.get(key);
  }
  push(obj, event) {
    if (this.done) return;
    if (obj === '[DONE]') { this.end(); return; }
    if (obj.error || obj.type === 'error') throw new Error("The upstream service returned an error while streaming");
    if (this.from === this.to) {
      if (obj.model) obj = { ...obj, model: this.model };
      if (obj.message?.model) obj = { ...obj, message: { ...obj.message, model: this.model } };
      this.write(frame(obj, event));
      if (obj.type === 'message_stop') this.done = true;
      return;
    }
    if (this.to === 'anthropic') {
      if (!this.started) {
        this.started = true;
        this.a('message_start', { message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: anthropicUsage(obj.usage) } });
      }
      if (obj.usage) this.usage = { ...this.usage, ...obj.usage };
      const choice = obj.choices?.[0];
      const delta = choice?.delta || {};
      if (delta.reasoning_content) {
        const index = this.block('thinking', { type: 'thinking', thinking: '', signature: '' });
        this.a('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: delta.reasoning_content } });
      }
      if (delta.content) {
        const index = this.block('text', { type: 'text', text: '' });
        this.a('content_block_delta', { index, delta: { type: 'text_delta', text: delta.content } });
      }
      for (const t of delta.tool_calls || []) {
        const key = 'tool-' + t.index;
        if (!this.blocks.has(key) && (!t.id || !t.function?.name)) throw new Error("Tool call is missing an ID or name");
        const index = this.block(key, { type: 'tool_use', id: t.id, name: t.function?.name, input: {} });
        if (t.function?.arguments) {
          this.toolArgumentRemainders ||= new Map();
          const partial = (this.toolArgumentRemainders.get(key) || '') + t.function.arguments;
          let length = partial.length;
          const unicode = /\\u[\da-f]{0,3}$/i.exec(partial);
          if (unicode) {
            let preceding = 0;
            for (let index = unicode.index - 1; index >= 0 && partial[index] === '\\'; index--) preceding++;
            if (preceding % 2 === 0) length = unicode.index;
          }
          const slashes = /\\+$/.exec(partial);
          if (slashes && slashes[0].length % 2) length = Math.min(length, partial.length - 1);
          if (/[\uD800-\uDBFF]$/.test(partial)) length = Math.min(length, partial.length - 1);
          if (length) this.a('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: partial.slice(0, length) } });
          if (length < partial.length) this.toolArgumentRemainders.set(key, partial.slice(length));
          else this.toolArgumentRemainders.delete(key);
        }
      }
      if (choice?.finish_reason) this.finish = choice.finish_reason;
    } else {
      if (obj.type === 'message_start') {
        this.id = obj.message.id;
        this.usage = { ...obj.message.usage };
        this.o({ role: 'assistant', content: '' });
      } else if (obj.type === 'content_block_start') {
        const b = obj.content_block;
        if (b.type === 'tool_use') {
          const index = this.blocks.size;
          this.blocks.set(obj.index, index);
          this.o({ tool_calls: [{ index, id: b.id, type: 'function', function: { name: b.name, arguments: Object.keys(b.input || {}).length ? JSON.stringify(b.input) : '' } }] });
        } else if (b.type === 'text' && b.text) this.o({ content: b.text });
        else if (b.type === 'thinking' && b.thinking) this.o({ reasoning_content: b.thinking });
        else if (!['text', 'thinking'].includes(b.type)) unsupported(b.type);
      } else if (obj.type === 'content_block_delta') {
        const d = obj.delta;
        if (d.type === 'text_delta') this.o({ content: d.text });
        else if (d.type === 'thinking_delta') this.o({ reasoning_content: d.thinking });
        else if (d.type === 'input_json_delta') this.o({ tool_calls: [{ index: this.blocks.get(obj.index), function: { arguments: d.partial_json } }] });
      } else if (obj.type === 'message_delta') {
        this.usage = { ...this.usage, ...obj.usage };
        this.finish = stopToO(obj.delta?.stop_reason);
      } else if (obj.type === 'message_stop') this.end();
    }
  }
  end() {
    if (this.done) return;
    if (this.toolArgumentRemainders?.size) throw new Error('The upstream stream ended inside a Unicode tool argument escape');
    this.done = true;
    if (this.from === this.to) { if (this.to === 'openai') this.write(frame('[DONE]')); return; }
    if (this.to === 'anthropic') {
      for (const index of this.blocks.values()) this.a('content_block_stop', { index });
      this.a('message_delta', { delta: { stop_reason: stopToA(this.finish), stop_sequence: null }, usage: anthropicUsage(this.usage) });
      this.a('message_stop');
    } else {
      this.o({}, this.finish);
      const usage = openUsage(this.usage);
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      this.o({}, null, usage);
      this.write(frame('[DONE]'));
    }
  }
}

module.exports = { convertRequest, convertResponse, SSEParser, StreamConverter, frame };
