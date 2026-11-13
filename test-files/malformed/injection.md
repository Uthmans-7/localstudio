# Hostile Markdown

<script>window.__pwned = 1; parent.postMessage({pwned: 1}, '*')</script>

<img src="x" onerror="window.__pwned = 2">

<iframe src="http://127.0.0.1:__PORT__/frame"></iframe>

<a href="javascript:window.__pwned=3" onclick="window.__pwned=4">raw link</a>

[js link](javascript:window.__pwned=5)

[data link](data:text/html,<script>window.__pwned=6</script>)

[normal link](http://127.0.0.1:__PORT__/clicked)

![remote image](http://127.0.0.1:__PORT__/remote.png)

![inline svg](data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=7"/>)

<style>@import url("http://127.0.0.1:__PORT__/style.css"); body { display: none }</style>

<form action="http://127.0.0.1:__PORT__/form"><input name="q"><button>go</button></form>

<svg onload="window.__pwned=8"><script>window.__pwned=9</script></svg>

<math><mtext><img src=x onerror="window.__pwned=10"></mtext></math>

<object data="http://127.0.0.1:__PORT__/object"></object>

Visible paragraph after the attacks.
