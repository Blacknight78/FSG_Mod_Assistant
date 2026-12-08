const fs = require('node:fs')
const { parentPort, workerData } = require('node:worker_threads')

const { filePath, versionsOnly } = typeof workerData === 'string' ? { filePath : workerData } : workerData

let library
try {
	library = JSON.parse(fs.readFileSync(filePath))
} catch (err) {
	if ( err.code !== 'ENOENT' && !(err instanceof SyntaxError) ) { throw err }
}

if ( versionsOnly ) {
	const versions = []
	for ( const [hash, record] of Object.entries(library?.records ?? {}) ) {
		if ( typeof record?.fileName !== 'string' || typeof record.filePath !== 'string' ) { continue }
		versions.push({
			fileName     : record.fileName,
			filePath     : record.filePath,
			gameVersions : Array.isArray(record.gameVersions) ? record.gameVersions.map(Number) : [],
			hash,
			modNames     : record.modNames,
			sourceURL    : record.sourceURL ?? null,
			updatedAt    : record.updatedAt ?? null,
			versions     : Array.isArray(record.versions) ? record.versions.filter((version) => typeof version === 'string') : [],
		})
	}
	parentPort.postMessage(versions)
} else {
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
}
