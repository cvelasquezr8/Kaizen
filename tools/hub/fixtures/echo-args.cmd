@echo off
rem Test stand-in for the claude executable. Writes each received argument on its own line to the file named by
rem ECHO_ARGS_OUT, and the pane environment it was started with as JSON to that path plus ".env".
rem Node parses the raw command line (%*) with the same rules a real program would, so quotes and semicolons survive.
node -e "const fs=require('fs');const out=process.env.ECHO_ARGS_OUT;fs.writeFileSync(out+'.env',JSON.stringify({CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,KAIZEN_ROLE:process.env.KAIZEN_ROLE,KAIZEN_PANE:process.env.KAIZEN_PANE}));fs.writeFileSync(out,process.argv.slice(1).join('\n')+'\n')" -- %*
