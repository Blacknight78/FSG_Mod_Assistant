/* eslint-disable no-await-in-loop */
const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const MODHUB_NOT_FOUND_DETAIL = 'ModHub currently reports this listing as not found. It may be unpublished, removed, or not live yet. The downloader will retry it after six hours.'

function parseImportURL(value) {
	const url = new URL(value.trim())
	if ( url.protocol !== 'https:' || url.username || url.password || url.port ) {
		throw new Error('Unsupported link. Use a public HTTPS ModHub mod page or GitHub repository/release page. For other sites, download the ZIP and import it from a folder.')
	}
	const host = url.hostname.toLowerCase().replace(/^www\./u, '')
	if ( host === 'farming-simulator.com' && /^\d+$/u.test(url.searchParams.get('mod_id') ?? '') ) {
		const id = url.searchParams.get('mod_id')
		return { type : 'modhub', id, url : `https://www.farming-simulator.com/mod.php?mod_id=${id}` }
	}
	const parts = url.pathname.split('/').filter(Boolean)
	if ( host === 'github.com' && parts.length >= 2 && parts.slice(0, 2).every((part) => /^[\w.-]+$/u.test(part)) ) {
		const base = `https://github.com/${parts[0]}/${parts[1]}`
		if ( parts.length > 2 && !(parts[2] === 'releases' && (parts.length === 3 || (parts[3] === 'latest' && parts.length === 4) || (parts[3] === 'tag' && parts.length >= 5))) ) {
			throw new Error('Use a GitHub repository or release page, not a source archive or file link.')
		}
		const tag = parts[3] === 'tag' ? decodeURIComponent(parts.slice(4).join('/')) : null
		return { owner : parts[0], repo : parts[1], tag, type : 'github', url : tag ? `${base}/releases/tag/${encodeURIComponent(tag)}` : base }
	}
	throw new Error('Unsupported link. Automatic link import only supports ModHub mod pages and GitHub repositories/releases. For other sites, download the ZIP and import it from a folder.')
}

async function pool(values, limit, operation) {
	let next = 0
	await Promise.all(Array.from({ length : Math.min(limit, values.length) }, async () => {
		while ( next < values.length ) {
			const index = next++
			await operation(values[index], index)
		}
	}))
}

function fingerprint(stat) { return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}` }

async function loadCatalogueCategory(deps, id, name, categoryPath, progress, completed, total) {
	let resolvedCategoryPath = categoryPath
	progress({ completed : completed - 1, label : `Loading tags for ${name}`, total })
	try { resolvedCategoryPath = await deps.category(id) } catch { resolvedCategoryPath = [] }
	if ( deps.cancelled?.() ) { return { cancelled : true, categoryPath : resolvedCategoryPath } }
	progress({ completed, label : `Loaded tags for ${name}`, total })
	return { cancelled : false, categoryPath : resolvedCategoryPath }
}

class VaultImportService {
	constructor(deps) {
		this.deps = deps
		this.rows = new Map()
		this.busy = false
		this.cancelled = false
		this.owner = null
		this.registration = Promise.resolve()
		this.activeControllers = new Set()
	}
	cancel(owner) {
		if ( owner !== this.owner ) { return }
		this.cancelled = true
		for ( const controller of this.activeControllers ) { controller.abort(new Error('Download batch cancelled by the user.')) }
	}
	setDownloadLimit(owner, limit) {
		if ( owner !== this.owner || !this.livePool ) { throw new Error('No active download run.') }
		this.livePool.setLimit(limit)
		return this.livePool.limit
	}
	async job(owner, operation, options = {}) {
		if ( this.busy ) { throw new Error('Another import operation is running.') }
		this.busy = true
		this.owner = owner
		this.cancelled = false
		try {
			this.deps.begin?.(options)
			return await operation()
		} finally {
			this.livePool = null
			this.deps.end?.()
			this.busy = false
		}
	}
	view() {
		return [...this.rows.values()].map(({ filePath : _filePath, stamp : _stamp, hash : _hash, ...row }) => row)
	}
	add(row) {
		const entry = { assets : [], id : crypto.randomUUID(), status : 'Ready', ...row }
		this.rows.set(entry.id, entry)
		return entry
	}
	async scan(owner, folder, recursive, progress) {
		return this.job(owner, async () => {
			this.rows.clear()
			const pending = [folder]
			const seen = new Set()
			while ( pending.length !== 0 && !this.cancelled ) {
				const current = pending.pop()
				let entries
				try { entries = await fs.readdir(current, { withFileTypes : true }) } catch (err) {
					this.add({ name : current, status : 'Error', detail : err.message }); continue
				}
				for ( const entry of entries ) {
					if ( this.cancelled ) { break }
					if ( this.rows.size >= 10000 ) { throw new Error('Scan limited to 10,000 files. Choose a smaller folder.') }
					const filePath = path.join(current, entry.name)
					if ( this.deps.insideVault?.(filePath) ) { continue }
					if ( entry.isDirectory() && recursive ) { pending.push(filePath); continue }
					if ( !entry.isFile() ) { continue }
					if ( !entry.name.toLowerCase().endsWith('.zip') ) { continue }
					const row = this.add({ filePath, kind : 'folder', name : entry.name, source : filePath })
					try {
						const before = await fs.stat(filePath)
						const meta = this.deps.inspect(filePath)
						row.hash = await this.deps.hash(filePath)
						row.stamp = fingerprint(before)
						if ( row.stamp !== fingerprint(await fs.stat(filePath)) ) { throw new Error('File changed during scan. Retry when its download is complete.') }
						row.version = meta.version
						row.game = meta.gameVersion
						row.status = seen.has(row.hash) ? 'Duplicate in batch' : await this.deps.exists(row.hash) ? 'Already in Vault' : 'Ready'
						seen.add(row.hash)
					} catch (err) { row.status = 'Error'; row.detail = err.message }
					progress({ label : `Scanned ${this.rows.size} ZIP files`, completed : this.rows.size })
				}
			}
			return { rows : this.view(), cancelled : this.cancelled }
		})
	}
	async resolve(owner, text, progress, options = {}) {
		return this.job(owner, async () => {
			this.rows.clear()
			const links = String(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
			const maxLinks = Number.isInteger(options.maxLinks) ? options.maxLinks : 200
			const sourceLabel = typeof options.sourceLabel === 'string' && options.sourceLabel !== '' ? options.sourceLabel : 'links'
			if ( links.length > maxLinks ) { throw new Error(`Import up to ${maxLinks} ${sourceLabel} per batch.`) }
			const seen = new Set()
			const rows = links.map((link) => this.add({ name : link, source : link, kind : 'url' }))
			let completed = 0
			const concurrency = Number.isInteger(options.concurrency) ? Math.max(1, Math.min(options.concurrency, 3)) : 3
			await pool(rows, concurrency, async (row) => {
				try {
					if ( this.cancelled ) { row.status = 'Cancelled'; return }
					const source = parseImportURL(row.source)
					if ( options.modhubOnly === true && source.type !== 'modhub' ) { throw new Error('Enter a public ModHub mod page link.') }
					const key = source.type === 'github' ? `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}/${source.tag ?? ''}` : source.url
					if ( seen.has(key) ) { row.status = 'Duplicate link'; return }
					seen.add(key)
					row.source = source.url
					row.sourceType = source.type
					if ( options.skipExistingModHub === true && source.type === 'modhub' && this.deps.hasModHubID?.(source.id) ) {
						row.modHubID = source.id
						row.status = 'Already in Vault'
						return
					}
					const result = await this.deps.resolve(source)
					Object.assign(row, result)
					row.status = row.assets.length > 1 ? 'Choose ZIP' : row.assets.length === 1 ? 'Ready' : 'No published mod ZIP'
				} catch (err) { row.status = 'Error'; row.detail = err.message }
				finally { progress({ label : `Resolved ${++completed} of ${rows.length} ${sourceLabel}`, completed, total : rows.length }) }
			})
			return { rows : this.view(), cancelled : this.cancelled }
		})
	}
	async estimateSelectedSize(owner, ids, progress) {
		if ( owner !== this.owner ) { throw new Error('Scan the catalogue first.') }
		if ( !Array.isArray(ids) || ids.length > 10000 ) { throw new Error('Invalid selection.') }
		return this.job(owner, async () => {
			const items = [...new Set(ids)].map((id) => this.rows.get(id)).filter((row) => row?.status === 'Ready')
			let bytes = 0
			let known = 0
			let completed = 0
			const results = []
			for ( const row of items ) {
				if ( this.cancelled ) { break }
				delete row.sizeReason
				try {
					const measured = await this.deps.size(row.modHubID, row)
					const size = typeof measured === 'number' ? measured : measured?.bytes
					if ( Number.isSafeInteger(size) && size > 0 ) {
						bytes += size
						known++
						row.sizeBytes = size
						row.sizeSource = typeof measured === 'object' ? measured.source ?? 'online' : 'online'
						results.push({ bytes : size, detail : row.detail ?? null, id : row.id, name : row.name, reason : null, source : row.sizeSource, status : row.status })
					} else {
						const reason = typeof measured === 'object' && typeof measured.reason === 'string' ? measured.reason : 'The server did not provide a usable file size.'
						row.sizeBytes = null
						row.sizeSource = null
						row.sizeReason = reason
						results.push({ bytes : null, detail : row.detail ?? null, id : row.id, name : row.name, reason, source : null, status : row.status })
					}
				} catch (err) {
					const unavailable = row.sourceType === 'modhub' && err.message === 'modhub_listing_not_found'
					if ( unavailable ) {
						this.deps.recordModHubUnavailable?.(row.modHubID)
						row.status = 'Unavailable on ModHub'
						row.detail = MODHUB_NOT_FOUND_DETAIL
					}
					const reason = unavailable ? MODHUB_NOT_FOUND_DETAIL : err instanceof Error ? err.message : String(err)
					row.sizeBytes = null
					row.sizeSource = null
					row.sizeReason = reason
					results.push({ bytes : null, detail : row.detail ?? null, id : row.id, name : row.name, reason, source : null, status : row.status })
				}
				progress({ completed : ++completed, total : items.length, label : `Checking download sizes: ${completed} of ${items.length}` })
			}
			return { bytes, cancelled : this.cancelled, known, results, total : items.length }
		})
	}
	async addModHubCatalogueEntry(entry, { loadMissingTags, progress, completed, total, seen }) {
		const id = String(entry?.id ?? '')
		if ( !/^\d+$/u.test(id) || seen.has(id) ) { return }
		seen.add(id)
		const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : `ModHub ${id}`
		let categoryPath = entry.categoryPath ?? []
		if ( loadMissingTags && categoryPath.length === 0 && typeof this.deps.category === 'function' ) {
			const category = await loadCatalogueCategory({ category : this.deps.category, cancelled : () => this.cancelled }, id, name, categoryPath, progress, completed, total)
			if ( category.cancelled ) { return }
			categoryPath = category.categoryPath
		}
		const unavailable = this.deps.isModHubUnavailable?.(id) === true
		this.add({
			assets : [],
			catalogue : true,
			categoryPath,
			customTags : entry.customTags,
			detail : unavailable ? MODHUB_NOT_FOUND_DETAIL : null,
			game : entry.game ?? null,
			kind : 'url',
			modHubID : id,
			modHubVersion : entry.version ?? null,
			name,
			source : `https://www.farming-simulator.com/mod.php?mod_id=${id}`,
			sourceType : 'modhub',
			status : this.deps.hasModHubID?.(id) ? 'Already in Vault' : unavailable ? 'Unavailable on ModHub' : 'Ready',
			version : entry.version ?? null,
		})
	}
	async scanModHubCatalogue(owner, entries, progress, { loadMissingTags = false } = {}) {
		return this.job(owner, async () => {
			this.rows.clear()
			if ( !Array.isArray(entries) || entries.length > 50000 ) { throw new Error('The ModHub catalogue could not be read.') }
			const seen = new Set()
			let completed = 0
			for ( const entry of entries ) {
				if ( this.cancelled ) { break }
				completed++
				if ( completed % 100 === 0 ) {
					progress({ completed : completed - 1, label : 'Comparing catalogue entries with the Vault', total : entries.length })
					await new Promise((resolve) => { setImmediate(resolve) })
					if ( this.cancelled ) { break }
				}
				await this.addModHubCatalogueEntry(entry, { completed, loadMissingTags, progress, seen, total : entries.length })
				if ( completed % 100 === 0 || completed === entries.length ) {
					progress({ completed, label : `Compared ${completed} catalogue entries with the Vault`, total : entries.length })
				}
			}
			progress({ completed, label : `Compared ${completed} catalogue entries with the Vault`, total : entries.length })
			return { rows : this.view(), cancelled : this.cancelled }
		})
	}
	async resolveSelectedAsset(row, context) {
		let asset = row.assets?.[0] ?? null
		if ( row.catalogue === true ) {
			context.emitProgress({ completed : context.state.completed, label : `Resolving ModHub download for ${row.name}`, phase : 'resolving', total : context.total })
			const resolved = await this.deps.resolve({ id : row.modHubID, type : 'modhub' })
			asset = resolved.assets?.[0] ?? null
			if ( !asset ) { throw new Error('ModHub does not currently provide a downloadable ZIP for this listing.') }
			Object.assign(row, resolved, { assets : [asset], modHubVersion : resolved.version ?? null, status : 'Ready' })
			this.deps.clearModHubUnavailable?.(row.modHubID)
		}
		return asset
	}
	async downloadSelectedAsset(row, asset, stage, controller, context, name) {
		context.emitProgress({ completed : context.state.completed, label : `Downloading ${name}`, phase : 'downloading', total : context.total })
		if ( asset ) {
			await this.deps.download(asset, stage, (bytesPerSecond) => {
				if ( Number.isFinite(bytesPerSecond) ) { context.speeds.set(row.id, bytesPerSecond) } else { context.speeds.delete(row.id) }
				context.emitProgress({ completed : context.state.completed, label : `Downloading ${name}`, total : context.total })
			}, controller.signal)
			return
		}
		if ( fingerprint(await fs.stat(row.filePath)) !== row.stamp ) { throw new Error('File changed since review. Scan again.') }
		await fs.copyFile(row.filePath, stage)
		if ( fingerprint(await fs.stat(row.filePath)) !== row.stamp || await this.deps.hash(stage) !== row.hash ) { throw new Error('File changed while copying. Scan again.') }
	}
	async registerSelectedAsset(row, asset, stage, root, context) {
		const name = path.basename(stage)
		context.emitProgress({ completed : context.state.completed, label : `Verifying ${name}`, phase : 'verifying', total : context.total })
		const meta = this.deps.inspect(stage)
		const hash = await this.deps.hash(stage)
		const commit = this.registration.then(async () => {
			if ( this.deps.root() !== root ) { throw new Error('Vault location changed. Review and retry.') }
			if ( this.cancelled ) { row.status = 'Cancelled'; return }
			context.emitProgress({ completed : context.state.completed, label : `Registering ${name} in the Vault`, phase : 'registering', total : context.total })
			const exists = await this.deps.exists(hash)
			await this.deps.register(stage, {
				...meta,
				modHubID : row.modHubID ?? null,
				modHubReleased : row.modHubReleased ?? null,
				modHubScreenshots : row.modHubScreenshots ?? [],
				modHubVersion : row.sourceType === 'modhub' ? row.modHubVersion ?? row.version : null,
				source : row.sourceType ?? 'Folder import',
				sourceURL : asset ? row.source : null,
			}, context.options.batchRegistration === true)
			Object.assign(row, { game : meta.gameVersion, status : exists ? 'Already in Vault' : 'Imported', version : meta.version })
		})
		this.registration = commit.catch(() => {})
		await commit
	}
	markSelectedImportFailure(row, err, controller) {
		if ( row.sourceType === 'modhub' && err.message === 'modhub_listing_not_found' ) {
			this.deps.recordModHubUnavailable?.(row.modHubID)
			Object.assign(row, { detail : MODHUB_NOT_FOUND_DETAIL, status : 'Unavailable on ModHub' })
			return
		}
		Object.assign(row, { detail : err.message, status : this.cancelled && controller.signal.aborted ? 'Cancelled' : 'Error' })
	}
	async importSelectedRow(row, context) {
		let temp = null
		const controller = new AbortController()
		this.activeControllers.add(controller)
		try {
			const asset = await this.resolveSelectedAsset(row, context)
			temp = await fs.mkdtemp(path.join(this.deps.temp(), 'fsg-vault-import-'))
			const name = asset?.name ?? row.name
			if ( path.basename(name) !== name || /[\\/:]/u.test(name) || !name.toLowerCase().endsWith('.zip') ) { throw new Error('Invalid mod ZIP filename.') }
			const stage = path.join(temp, name)
			await this.downloadSelectedAsset(row, asset, stage, controller, context, name)
			if ( this.cancelled ) { Object.assign(row, { status : 'Cancelled' }); return }
			await this.registerSelectedAsset(row, asset, stage, context.root, context)
		} catch (err) {
			this.markSelectedImportFailure(row, err, controller)
		} finally {
			this.activeControllers.delete(controller)
			context.speeds.delete(row.id)
			if ( temp ) {
				context.emitProgress({ completed : context.state.completed, label : `Cleaning temporary files for ${row.name}`, phase : 'cleaning', total : context.total })
				await fs.rm(temp, { recursive : true, force : true }).catch(() => {})
			}
			context.activeJobs.delete(row.id)
			context.emitProgress({ completed : ++context.state.completed, label : `Processed ${context.state.completed} of ${context.total}`, total : context.total })
		}
	}
	async processImportQueueItem(row, context) {
		context.activeJobs.add(row.id)
		if ( this.cancelled ) {
			row.status = 'Cancelled'
			context.activeJobs.delete(row.id)
			context.emitProgress({ completed : ++context.state.completed, label : `Cancelled ${row.name}`, total : context.total })
			return
		}
		if ( context.options.skipExistingModHub === true && row.sourceType === 'modhub' && this.deps.hasModHubID?.(row.modHubID) ) {
			row.status = 'Already in Vault'
			context.activeJobs.delete(row.id)
			context.emitProgress({ completed : ++context.state.completed, label : `Skipped ${row.name}; it is already in the Vault`, total : context.total })
			return
		}
		await this.importSelectedRow(row, context)
	}
	async run(owner, selections, progress, options = {}) {
		if ( owner !== this.owner ) { throw new Error('Review the files or links before importing.') }
		return this.job(owner, async () => {
			if ( !Array.isArray(selections) || selections.length === 0 || selections.length > 10000 ) { throw new Error('Select mods to import.') }
			const root = this.deps.root()
			const seen = new Set()
			const selected = selections.map((selection) => {
				const row = this.rows.get(selection.id)
				if ( !row || seen.has(row.id) || !['Ready', 'Choose ZIP'].includes(row.status) ) { throw new Error('Selection is stale. Review the import again.') }
				seen.add(row.id)
				const asset = row.kind === 'url' ? row.assets[selection.asset] ?? null : null
				if ( row.kind === 'url' && !asset && row.catalogue !== true ) { throw new Error('Choose a release ZIP for every selected link.') }
				return { row, asset }
			})
			const state = { completed : 0 }
			const speeds = new Map()
			const activeJobs = new Set()
			const emitProgress = (payload) => progress({ ...payload, activeDownloads : activeJobs.size, bytesPerSecond : [...speeds.values()].reduce((sum, speed) => sum + speed, 0) })
			const downloadPool = new (require('./liveDownloadPool').LiveDownloadPool)(options.sequential === true ? 1 : 2)
			if ( options.liveConcurrency === true ) {
				downloadPool.setLimit(options.concurrency ?? 1)
				this.livePool = downloadPool
			}
			const context = { activeJobs, emitProgress, options, root, speeds, state, total : selected.length }
			try {
				await downloadPool.run(selected, ({ row }) => this.processImportQueueItem(row, context))
			} finally {
				if ( options.batchRegistration === true ) {
					emitProgress({ completed : state.completed, label : 'Saving imported mods to the Vault', phase : 'registering', total : context.total })
					await this.deps.flushRegistration()
				}
			}
			return { rows : this.view(), cancelled : this.cancelled }
		}, options)
	}
}

module.exports = { VaultImportService, parseImportURL, fingerprint }
