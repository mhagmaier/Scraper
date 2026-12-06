// Local fixtures: a target site with anti-bot behaviours and fake upstream proxies.
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

export async function startTarget() {
  const counters = new Map();
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const html = (s, code = 200, extra = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...extra }); res.end(s); };
    switch (u.pathname) {
      case '/ok':
        return html(`<html><head><title>Fixture</title><meta name="description" content="desc">
          <script type="application/ld+json">{"@type":"Product","name":"Widget"}</script></head>
          <body><main><h1>Hello</h1><p class="price" data-v="9.99">$9.99</p>
          <ul><li class="item"><a href="/a">A</a><span>one</span></li><li class="item"><a href="/b">B</a><span>two</span></li></ul>
          <table><tr><th>k</th><th>v</th></tr><tr><td>x</td><td>1</td></tr></table></main></body></html>`);
      case '/flaky': { // first n hits per key are blocked with a Cloudflare-style 403
        const key = u.searchParams.get('key'); const n = Number(u.searchParams.get('n') || 2);
        const c = (counters.get(key) || 0) + 1; counters.set(key, c);
        if (c <= n) return html('<html><head><title>Just a moment...</title></head><body>cf</body></html>', 403, { server: 'cloudflare' });
        return html('<html><title>ok</title><body>passed after ' + c + '</body></html>');
      }
      case '/taint': { // first visit: blocked + sets a flagged cookie; clients that replay it stay blocked forever
        if ((req.headers.cookie || '').includes('flagged=1')) return html('<html><head><title>Just a moment...</title></head></html>', 403);
        const key = u.searchParams.get('key'); const c = (counters.get(key) || 0) + 1; counters.set(key, c);
        if (c === 1) return html('<html><head><title>Just a moment...</title></head></html>', 403, { 'set-cookie': 'flagged=1; Path=/' });
        return html('<html><title>ok</title><body>clean retry passed</body></html>', 200, { 'set-cookie': 'good=1; Path=/' });
      }
      case '/challenge':
        return html('<html><head><title>Just a moment...</title></head><body><div id="cf"></div></body></html>');
      case '/redirect':
        res.writeHead(302, { location: '/cookie', 'set-cookie': 'sid=abc123; Path=/' }); return res.end();
      case '/cookie':
        return html(`<p id="c">${req.headers.cookie || 'none'}</p>`);
      case '/headers':
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(req.headers));
      case '/gzip':
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        return res.end(zlib.gzipSync('compressed hello'));
      case '/post': {
        let b = ''; req.on('data', (d) => (b += d));
        return req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ method: req.method, body: b, ct: req.headers['content-type'] })); });
      }
      case '/js':
        return html(`<html><body><div id="app">loading</div><script>
          setTimeout(() => { document.getElementById('app').innerHTML = '<span class="late">rendered by js</span>'; }, 300);
        </script></body></html>`);
      case '/infinite':
        return html(`<html><body style="margin:0"><div id="list"></div><script>
          let n = 0; const add = () => { for (let i = 0; i < 20; i++) { const d = document.createElement('div'); d.className='row'; d.style.height='100px'; d.textContent='row '+(n++); list.appendChild(d); } };
          add(); addEventListener('scroll', () => { if (innerHeight + scrollY >= document.body.scrollHeight - 50 && n < 100) add(); });
        </script></body></html>`);
      case '/form':
        return html(`<html><body><input id="q"><button id="go" onclick="document.getElementById('out').textContent='you typed '+document.getElementById('q').value">go</button><p id="out"></p></body></html>`);
      case '/json':
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"a":1}');
      case '/slow':
        return setTimeout(() => html('slow'), Number(u.searchParams.get('ms') || 5000));
      default:
        return html('<h1>not found</h1>', 404);
    }
  });
  const port = await listen(srv);
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}

/**
 * A CONNECT proxy. mode: 'good' tunnels to the requested host; 'banned' tunnels to a server that always 403s;
 * 'dead' refuses connections. Records hits and the auth header it received.
 */
export async function startProxy(mode = 'good') {
  const stats = { hits: 0, auths: [] };
  let banPort;
  let banSrv;
  if (mode === 'banned') {
    banSrv = http.createServer((req, res) => { res.writeHead(403, { 'content-type': 'text/html' }); res.end('<title>Access Denied</title>'); });
    banPort = await listen(banSrv);
  }
  // Absolute-form forwarding (how clients proxy plain-http targets).
  const srv = http.createServer((req, res) => {
    stats.hits++;
    stats.auths.push(req.headers['proxy-authorization'] || null);
    if (mode === 'dead') return req.socket.destroy();
    const target = new URL(req.url);
    const headers = { ...req.headers };
    delete headers['proxy-authorization']; delete headers['proxy-connection'];
    const up = http.request({
      host: '127.0.0.1', port: mode === 'banned' ? banPort : target.port, method: req.method,
      path: target.pathname + target.search, headers,
    }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  srv.on('connect', (req, sock, head) => {
    stats.hits++;
    stats.auths.push(req.headers['proxy-authorization'] || null);
    if (mode === 'dead') return sock.destroy();
    const [host, port] = mode === 'banned' ? ['127.0.0.1', banPort] : req.url.split(':');
    const up = net.connect(Number(port), host, () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  const port = await listen(srv);
  return {
    url: `http://user:pass@127.0.0.1:${port}`,
    stats,
    close: async () => { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); if (banSrv) await new Promise((r) => banSrv.close(r)); },
  };
}
