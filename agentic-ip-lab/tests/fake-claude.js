'use strict';
// client Claude finto, a copione: ogni elemento è una funzione (params) => risposta
exports.script = (steps, log = []) => { let i = 0; return () => ({ messages: { create: async (params) => { log.push(JSON.parse(JSON.stringify({ n: params.messages.length, last: params.messages[params.messages.length - 1] }))); const f = steps[Math.min(i++, steps.length - 1)]; if (f instanceof Error) throw f; return f(params); } } }); };
const u = (id, name, input) => ({ type: 'tool_use', id, name, input });
exports.turn = (text, ...tools) => () => ({ stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50 }, content: [{ type: 'thinking', thinking: 'sintesi del ragionamento', signature: 'x' }, { type: 'text', text }, ...tools] });
exports.use = u;
