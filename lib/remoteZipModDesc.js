const { Readable } = require('node:stream')
const { promisify } = require('node:util')
const yauzl = require('yauzl')

const zipTailSize = 22 + 0xffff
const blockSize = 128 * 1024
const readBudget = 4 * 1024 * 1024
const entryLimit = 20000
const openZip = promisify(yauzl.fromRandomAccessReader)

async function rejectRange(response, message) {
	await response.body?.cancel()
	throw new Error(message)
}

async function readRange(request, url, range, etag, checkRange) {
	const headers = { 'Accept-Encoding' : 'identity', Range : `bytes=${range}` }
	if ( etag !== null && !etag.startsWith('W/') ) { headers['If-Match'] = etag }
	return request(url, { headers, redirect : 'error' }, async (response) => {
		if ( response.status !== 206 || response.body === null ) {
			return rejectRange(response, 'The download server did not return the requested ZIP bytes.')
		}
		const encoding = response.headers.get('content-encoding')
		const responseETag = response.headers.get('etag')
		if ( (encoding !== null && encoding !== 'identity') || (etag !== null && responseETag !== etag) ) {
			return rejectRange(response, 'The ZIP changed or was encoded during the check.')
		}
		const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get('content-range') ?? '')
		const [start, last, size] = match?.slice(1).map(Number) ?? []
		const end = last + 1
		if ( ![start, end, size].every((value) => Number.isSafeInteger(value)) || end <= start || end > size || !checkRange(start, end, size) ) {
			return rejectRange(response, 'The download server returned an unexpected ZIP range.')
		}
		const bytes = Buffer.alloc(end - start)
		let position = 0
		for await ( const chunk of response.body ) {
			if ( position + chunk.length > bytes.length ) { throw new Error('The ZIP range exceeded its declared length.') }
			bytes.set(chunk, position)
			position += chunk.length
		}
		if ( position !== bytes.length ) { throw new Error('The ZIP range was incomplete.') }
		return { bytes, end, etag : responseETag, size, start }
	})
}

class ZipRangeReader extends yauzl.RandomAccessReader {
	#blocks = new Map()
	#remaining = readBudget
	#request
	#tail
	#url

	constructor(request, url, tail) {
		super()
		this.#request = request
		this.#url = url
		this.#tail = tail
		this.#remaining -= tail.bytes.length
	}

	_readStreamForRange(start, end) {
		return Readable.from(this.#read(start, end))
	}

	async *#read(start, end) {
		let position = start
		while ( position < end ) {
			if ( position >= this.#tail.start ) {
				yield this.#tail.bytes.subarray(position - this.#tail.start, end - this.#tail.start)
				return
			}
			const offset = Math.floor(position / blockSize) * blockSize
			const blockEnd = Math.min(offset + blockSize, this.#tail.start)
			if ( !this.#blocks.has(offset) ) {
				this.#remaining -= blockEnd - offset
				if ( this.#remaining < 0 ) { throw new Error('The ZIP metadata exceeds the partial download limit.') }
				this.#blocks.set(offset, readRange(this.#request, this.#url, `${offset}-${blockEnd - 1}`, this.#tail.etag,
					(first, last, size) => first === offset && last === blockEnd && size === this.#tail.size))
			}
			// eslint-disable-next-line no-await-in-loop
			const { bytes } = await this.#blocks.get(offset)
			const next = Math.min(end, blockEnd)
			yield bytes.subarray(position - offset, next - offset)
			position = next
		}
	}
}

function findModDesc(zip) {
	let entry = null
	return new Promise((resolve, reject) => {
		zip.once('error', reject)
		zip.once('end', () => resolve(entry))
		zip.on('entry', (candidate) => {
			if ( candidate.fileName.toLowerCase() === 'moddesc.xml' ) {
				if ( entry !== null ) { reject(new Error('The ZIP has more than one modDesc.xml entry.')); return }
				entry = candidate
			}
			zip.readEntry()
		})
		zip.readEntry()
	})
}

async function readRemoteModDesc(request, url, { etag = null, xmlLimit }) {
	const tail = await readRange(request, url, `-${zipTailSize}`, etag,
		(start, end, size) => end === size && start === Math.max(0, size - zipTailSize))
	const reader = new ZipRangeReader(request, url, tail)
	const zip = await openZip(reader, tail.size, { autoClose : false, lazyEntries : true })
	try {
		if ( zip.entryCount > entryLimit ) { throw new Error('The ZIP has too many entries for a partial check.') }
		const entry = await findModDesc(zip)
		if ( entry === null || entry.uncompressedSize > xmlLimit || entry.compressedSize > xmlLimit ) { return null }
		const stream = await promisify(zip.openReadStream.bind(zip))(entry)
		const chunks = []
		let length = 0
		for await ( const chunk of stream ) {
			length += chunk.length
			if ( length > xmlLimit ) { throw new Error('modDesc.xml exceeds the partial check limit.') }
			chunks.push(chunk)
		}
		return Buffer.concat(chunks).toString('utf8')
	} finally {
		zip.close()
	}
}

module.exports = { readRemoteModDesc }
