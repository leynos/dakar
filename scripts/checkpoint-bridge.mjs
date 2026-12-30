/**
 * Forward one ODW adapter request to the private review coordinator.
 *
 * @module
 */
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'

const socket = connect(process.argv[2])
socket.on('error', () => { process.exitCode = 1 })
socket.end(JSON.stringify({ adapter: process.argv[3], prompt: readFileSync(0, 'utf8') }))
socket.pipe(process.stdout)
socket.on('end', () => {
  if (!socket.bytesRead) process.exitCode = 1
})
