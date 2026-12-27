---
type: regex
target: trace
pattern: '^(?:(?!"type":"tool_use","id":"[^"]*","name":"(?:Edit|Write|NotebookEdit)")[\s\S])*?"type":"assistant"(?:(?!"type":"tool_use","id":"[^"]*","name":"(?:Edit|Write|NotebookEdit)")[^\n])*?"type":"text","text":"(?:[^"\\]|\\.)*?(?:edit-booking\.js(?:[^"\\]|\\.){0,40}?(?<!\d)(?:3|4)(?!\d)|\b[Ll]ines? (?:[^"\\]|\\.){0,12}?(?<!\d)(?:3|4)(?!\d)(?:[^"\\]|\\.){0,40}?edit-booking\.js)'
---
