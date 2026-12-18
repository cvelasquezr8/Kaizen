@echo off
rem Test stand-in for the claude executable. Writes each received argument on its own line to the file named by
rem ECHO_ARGS_OUT, and the pane environment it was started with as JSON to that path plus ".env" (READY_EXISTS says whether
rem the file named by ECHO_READY was already in place). ECHO_ARGS_TOUCH, when set, names a file to create before exiting, and
rem ECHO_ARGS_EXIT the exit code to end with. Node parses the raw command line (%*) with the same rules a real program would,
rem so quotes and semicolons survive.
node -e "const fs=require('fs');const e=process.env;fs.writeFileSync(e.ECHO_ARGS_OUT+'.env',JSON.stringify({CLAUDE_CONFIG_DIR:e.CLAUDE_CONFIG_DIR,KAIZEN_ROLE:e.KAIZEN_ROLE,KAIZEN_PANE:e.KAIZEN_PANE,READY_EXISTS:fs.existsSync(e.ECHO_READY||'')}));fs.writeFileSync(e.ECHO_ARGS_OUT,process.argv.slice(1).join('\n')+'\n');if(e.ECHO_ARGS_TOUCH)fs.writeFileSync(e.ECHO_ARGS_TOUCH,'');process.exitCode=Number(e.ECHO_ARGS_EXIT||0)" -- %*
