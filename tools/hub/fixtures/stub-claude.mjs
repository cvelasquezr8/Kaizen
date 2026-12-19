// Stand-in for claude in the layout probe: a process that stays up until it is killed, whatever arguments it is given
// (the pane passes it the claude flags). It needs no network and no login.
console.log('stub claude: waiting until killed');
setInterval(() => {}, 60_000);
