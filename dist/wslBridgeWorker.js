#!/usr/bin/env node
'use strict';
const http = require('http');
const readline = require('readline');

const target = JSON.parse(process.argv[2] || '{}');

const inflightRequests = new Map();

function send(obj) {
  return process.stdout.write(JSON.stringify(obj) + '\n');
}

function makeRequestOptions(req) {
  const opts = {
    path: req.path,
    method: req.method || 'GET',
    headers: req.headers || {},
  };
  if (target.socketPath) {
    opts.socketPath = target.socketPath;
  } else {
    opts.hostname = target.host || 'localhost';
    opts.port = target.port || 80;
  }
  return opts;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;

  let req;
  try {
    req = JSON.parse(line);
  } catch (e) {
    send({ error: 'invalid JSON: ' + e.message });
    return;
  }

  if (req.abort) {
    const inflight = inflightRequests.get(req.id);
    if (inflight) {
      inflight.destroy();
      inflightRequests.delete(req.id);
    }
    return;
  }

  const { id, body, stream } = req;
  const opts = makeRequestOptions(req);

  const httpReq = http.request(opts, (res) => {
    const resHeaders = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) resHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    res.on('error', (e) => {
      inflightRequests.delete(id);
      send({ id, error: e.message });
    });

    if (stream) {
      send({ id, status: res.statusCode, headers: resHeaders });
      res.on('data', (chunk) => {
        const ok = send({ id, chunk: chunk.toString() });
        if (!ok) {
          res.pause();
          process.stdout.once('drain', () => res.resume());
        }
      });
      res.on('end', () => {
        inflightRequests.delete(id);
        send({ id, done: true });
      });
    } else {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        inflightRequests.delete(id);
        send({ id, status: res.statusCode, headers: resHeaders, body: Buffer.concat(chunks).toString() });
      });
    }
  });

  inflightRequests.set(id, httpReq);

  httpReq.on('error', (e) => {
    inflightRequests.delete(id);
    send({ id, error: e.message });
  });

  if (body) {
    httpReq.write(body);
  }
  httpReq.end();
});

rl.on('close', () => process.exit(0));

process.stderr.write('[wsl-bridge-worker] ready, target: ' + JSON.stringify(target) + '\n');
