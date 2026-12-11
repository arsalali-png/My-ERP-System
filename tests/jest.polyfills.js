/**
 * Jest runs each test file in a VM sandbox whose globals are not identical to
 * Node's. Some environments are missing TextEncoder/TextDecoder and the modern
 * stream classes, which libraries such as BSON (used by the MongoDB driver)
 * can depend on.
 *
 * This file guarantees those globals exist so a missing one can never be
 * mistaken for an application bug.
 *
 * NOTE: this file ALSO carries the fix for
 *   "Missing required sub-document 'driver' in the client metadata document"
 */
const { TextEncoder, TextDecoder } = require('node:util');
const { ReadableStream, WritableStream, TransformStream } = require('node:stream/web');
const { MessagePort } = require('node:worker_threads');

// -------------------------------------------------------------------------
// MongoDB test-binary pin.
//
// mongod 8.2.x rejects the Node driver's handshake inside Jest's VM sandbox
// ("Missing required sub-document 'driver'..."), so the suite pins the LTS
// line HERE, inside the worker process — a shell-exported MONGOMS_VERSION
// does not survive npm→jest→worker on every platform (observed on Windows).
// A value set in the shell still wins.
// -------------------------------------------------------------------------
process.env.MONGOMS_VERSION = process.env.MONGOMS_VERSION || '7.0.14';

if (typeof globalThis.TextEncoder === 'undefined') globalThis.TextEncoder = TextEncoder;
if (typeof globalThis.TextDecoder === 'undefined') globalThis.TextDecoder = TextDecoder;
if (typeof globalThis.ReadableStream === 'undefined') globalThis.ReadableStream = ReadableStream;
if (typeof globalThis.WritableStream === 'undefined') globalThis.WritableStream = WritableStream;
if (typeof globalThis.TransformStream === 'undefined') globalThis.TransformStream = TransformStream;
if (typeof globalThis.MessagePort === 'undefined') globalThis.MessagePort = MessagePort;