'use strict';

const resultText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text || '').join('\n')
    : content == null ? '' : JSON.stringify(content);

// Use explicit native error envelopes, not words such as "error" found in a
// successfully read file. Shell exit formats are limited to shell tools.
function failedToolResult(name, output, explicit = false) {
  if (explicit) return true;
  // SDK 0.1.20 adds a timestamp envelope to native Antigravity results.
  // Remove only that leading envelope, never timestamps in a tool's content.
  if (['run_command', 'replace_file_content', 'write_to_file', 'view_file', 'find_by_name', 'grep_search', 'list_dir',
    'read_file', 'write_file', 'edit_file', 'search_web', 'run_workflow', 'manage_task'].includes(name)) {
    const timestamp = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})';
    output = output.replace(new RegExp('^Created At: ' + timestamp + '\\r?\\n(?:Completed At: ' + timestamp + '\\r?\\n)?\\s*'), '');
  }
  if (/^(?:Tool error: |<tool_use_error>|<system>ERROR: Tool execution failed\.<\/system>|Error invalid tool call:)/.test(output)) return true;
  // Kimi 2.1 prefixes Bash's native failure envelope with elapsed time. Keep
  // this anchored and shell-specific so reading a log cannot look like a failure.
  if (name === 'Bash' && /^Wall time: \d+(?:\.\d+)? seconds\r?\n<system>ERROR: Tool execution failed\.<\/system>(?:\r?\n|$)/.test(output)) return true;
  if (name === 'apply_patch' && /^(?:apply_patch verification failed:|Invalid patch:|Failed to apply patch)/.test(output)) return true;
  if (name === 'search_replace' && /^The string to replace was not found in the file/.test(output)) return true;
  if (name === 'run_terminal_command') {
    const exit = /^exit: (-?\d+)(?:\r?\n|$)/.exec(output);
    return Boolean(exit && Number(exit[1]) !== 0);
  }
  const exit = ['pwsh', 'bash', 'sh', 'shell'].includes(name) ? /\[exit code: (-?\d+)\]\s*$/.exec(output)
    : ['shell_command', 'exec_command', 'run_command', 'Bash'].includes(name)
      ? (/^\s*(?:Exit code: ?|The command exited with code |Process exited with code )(-?\d+)/.exec(output)
        || /^\s*Chunk ID: [^\n]+\nWall time: [^\n]+\nProcess exited with code (-?\d+)/.exec(output)) : null;
  return Boolean(exit && Number(exit[1]) !== 0);
}

function collectToolResults(body, protocol) {
  const calls = new Map(), results = [];
  const call = (id, name, input) => calls.set(id, { id, name, input });
  const result = (id, value, is_error) => {
    const tool = calls.get(id); if (!tool) return;
    const output = resultText(value);
    const failed = failedToolResult(tool.name, output, is_error);
    results.push({ ...tool, output, is_error: failed, status: failed ? 'failed' : 'completed' });
  };
  if (protocol === 'responses') {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (['function_call', 'custom_tool_call'].includes(item.type)) call(item.call_id, item.name, item.arguments ?? item.input);
      else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) result(item.call_id, item.output);
    }
  } else for (const message of body.messages || []) {
    if (protocol === 'anthropic') {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block.type === 'tool_use') call(block.id, block.name, block.input);
        else if (block.type === 'tool_result') result(block.tool_use_id, block.content, block.is_error);
      }
    } else {
      for (const tool of message.tool_calls || []) call(tool.id, tool.function?.name, tool.function?.arguments);
      if (message.role === 'tool') result(message.tool_call_id, message.content);
    }
  }
  return results;
}
module.exports = { collectToolResults, failedToolResult };
