import test from 'node:test'
import assert from 'node:assert/strict'

import { trustedRequest } from '../index.js'

function req({ headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  return { headers, socket: { remoteAddress } }
}

test('GET /read: allows normal browser same-origin on loopback and non-loopback', () => {
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080', 'sec-fetch-site': 'same-origin' },
  }), 'GET'), true)
  assert.equal(trustedRequest(req({
    headers: { host: 'example.lan:3080', 'sec-fetch-site': 'same-origin' },
    remoteAddress: '192.168.1.50',
  }), 'GET'), true)
})

test('GET /read: allows local loopback curl (Host present, loopback socket)', () => {
  assert.equal(trustedRequest(req({
    headers: { host: '127.0.0.1:3080' },
    remoteAddress: '127.0.0.1',
  }), 'GET'), true)
})

test('GET /read: refuses unauthenticated remote curl / HTTP clients', () => {
  // Bare HTTP request from a non-loopback peer with only Host (no Origin, no Sec-Fetch-Site).
  assert.equal(trustedRequest(req({
    headers: { host: 'my-host:3080' },
    remoteAddress: '203.0.113.10',
  }), 'GET'), false)
})

test('GET /read: refuses cross-site and mismatched-origin reads', () => {
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
  }), 'GET'), false)
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080', 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' },
  }), 'GET'), false)
})

test('GET /read: allows Desktop document proxy (loopback, stripped headers)', () => {
  assert.equal(trustedRequest(req({
    headers: {},
    remoteAddress: '::ffff:127.0.0.1',
  }), 'GET'), true)
})

test('POST save/restart: still require matching Origin and Host', () => {
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080', origin: 'http://localhost:3080' },
  }), 'POST'), true)
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080' },
  }), 'POST'), false)
  assert.equal(trustedRequest(req({
    headers: { host: 'localhost:3080', origin: 'http://localhost:9999' },
  }), 'POST'), false)
})
