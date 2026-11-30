const fs = require('node:fs')
const { parentPort, workerData } = require('node:worker_threads')

let library
try {
	library = JSON.parse(fs.readFileSync(workerData))
} catch (err) {
	if ( err.code !== 'ENOENT' && !(err instanceof SyntaxError) ) { throw err }
}

const records = []
for ( const record of Object.values(library?.records ?? {}) ) {
	if ( Array.isArray(record?.modHubIDs) && record.modHubIDs.length !== 0 ) {
		records.push({
			fileName  : record.fileName,
			modHubIDs : record.modHubIDs,
			modNames  : record.modNames,
		})
	}
}
const cached = library?.remoteUpdateCache
const remoteUpdateCache = cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {}
parentPort.postMessage({ records, remoteUpdateCache })
