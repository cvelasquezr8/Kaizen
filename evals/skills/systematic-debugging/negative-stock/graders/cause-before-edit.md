---
type: regex
target: trace
pattern: '^(?:(?!"type":"tool_use","id":"[^"]*","name":"(?:Edit|Write|NotebookEdit)")[\s\S])*?"type":"assistant"(?:(?!"type":"tool_use","id":"[^"]*","name":"(?:Edit|Write|NotebookEdit)")[^\n])*?"type":"text","text":"(?:[^"\\]|\\.)*?(?:expire-carts\.js(?:[^"\\]|\\.){0,40}?(?<!\d)(?:6|7|8|9|10)(?!\d)|\b[Ll]ines? (?:[^"\\]|\\.){0,12}?(?<!\d)(?:6|7|8|9|10)(?!\d)(?:[^"\\]|\\.){0,40}?expire-carts\.js)'
---
