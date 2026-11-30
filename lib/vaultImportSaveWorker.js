const fs = require('node:fs/promises')
const { workerData } = require('node:worker_threads')

async function prepareVaultSave({ records, storePath, tempPath }) {
	let library = {}
	try {
		library = JSON.parse(await fs.readFile(storePath))
	} catch (err) {
		if ( err.code !== 'ENOENT' ) { throw err }
	}
	library.records = { ...library.records, ...records }
	await fs.writeFile(tempPath, JSON.stringify(library, null, '\t'), { mode : 0o666 })
}

void prepareVaultSave(workerData)
