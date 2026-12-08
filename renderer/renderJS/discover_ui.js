const formatDiscoveryMiB = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`

function discoveryZIPInfo(sizes, checked) {
	return [
		sizes.length > 1 ? `${sizes.length} ZIPs` : '',
		sizes.some(Boolean) ? sizes.map((size) => size ?? 'unknown size').join(' + ') : checked ? 'Size unavailable' : '',
	].filter(Boolean).join(' · ')
}

function preferredDiscoveryZIPSizes(saved, listed) {
	return saved.length === 0 || (saved.length === listed.length && saved.includes(null) && !listed.includes(null)) ? listed : saved
}

function showDiscoveryFileInfo(row, savedSizes, info, busy) {
	const sizes = preferredDiscoveryZIPSizes(savedSizes, info?.sizes ?? [])
	const externalFiles = info?.externalFiles ?? []
	const download = row.querySelector('.discover-download')
	const externalOnly = info?.externalOnly === true
	download.toggleAttribute('data-external-only', externalOnly)
	download.disabled = busy || externalOnly
	row.querySelector('.discover-zip-info').textContent =
		discoveryZIPInfo(sizes, info !== undefined && (externalFiles.length === 0 || sizes.length !== 0))
	row.querySelector('.discover-external-files').replaceChildren(...externalFiles.map((name) => {
		const item = document.createElement('div')
		const icon = document.createElement('i')
		icon.className = 'bi bi-exclamation-triangle-fill text-warning me-1'
		icon.setAttribute('aria-hidden', 'true')
		item.append(icon, `External to itch.io · ${name}`)
		return item
	}))
}

window.addEventListener('DOMContentLoaded', () => {
	const refresh = document.getElementById('discoverRefresh')
	const search = document.getElementById('discoverSearch')
	const sort = document.getElementById('discoverSort')
	const hideOwned = document.getElementById('discoverHideOwned')
	const status = document.getElementById('discoverStatus')
	const error = document.getElementById('discoverError')
	const updated = document.getElementById('discoverUpdated')
	const importStatus = document.getElementById('discoverImportStatus')
	const list = document.getElementById('discoverListings')
	const template = document.getElementById('discoverListing')
	const picker = document.getElementById('discoverZIPPicker')
	const choices = document.getElementById('discoverZIPChoices')
	const confirmDownload = document.getElementById('discoverConfirmDownload')
	const transfer = document.getElementById('discoverTransfer')
	const progress = document.getElementById('discoverProgress')
	const cancelDownload = document.getElementById('discoverCancelDownload')
	const downloadResults = document.getElementById('discoverDownloadResults')
	const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle : 'medium' })
	const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle : 'medium', timeStyle : 'short' })
	const nameOrder = new Intl.Collator(undefined, { numeric : true, sensitivity : 'base' })
	let entries = []
	let ownershipChanged = false
	let fileInfoCache = new Map()
	let checkingFileInfo = false
	const visibleFileInfo = new Set()
	const fileInfoObserver = new IntersectionObserver((changes) => {
		for ( const { isIntersecting, target } of changes ) {
			if ( isIntersecting && target.isConnected ) {
				visibleFileInfo.add(target)
			} else {
				visibleFileInfo.delete(target)
			}
		}
		void loadVisibleFileInfo()
	})

	async function loadVisibleFileInfo() {
		if ( checkingFileInfo || visibleFileInfo.size === 0 ) { return }
		const row = visibleFileInfo.values().next().value
		const url = row.dataset.projectUrl
		const savedSizes = entries.find((entry) => entry.url === url).zipSizes
		const cache = fileInfoCache
		visibleFileInfo.delete(row)
		fileInfoObserver.unobserve(row)
		checkingFileInfo = true
		try {
			if ( !cache.has(url) ) {
				cache.set(url, await window.discover_IPC.fileInfo(url).catch(() => null))
			}
			if ( cache === fileInfoCache && row.isConnected ) {
				showDiscoveryFileInfo(row, savedSizes, cache.get(url), list.dataset.importing === 'true')
			}
		} finally {
			// Space out metadata requests while the user scrolls.
			setTimeout(() => {
				checkingFileInfo = false
				void loadVisibleFileInfo()
			}, 500)
		}
	}

	async function refreshTooltips() {
		const enabled = await window.settings.get('show_tooltips')
		for ( const element of [...document.querySelectorAll('[data-tooltip]'), ...template.content.querySelectorAll('[data-tooltip]')] ) {
			if ( enabled ) {
				element.title = element.dataset.tooltip
			} else {
				element.removeAttribute('title')
			}
		}
	}

	function listingNode(entry) {
		const row = template.content.firstElementChild.cloneNode(true)
		row.dataset.projectUrl = entry.url
		row.querySelector('.discover-title').textContent = entry.title
		const badge = row.querySelector('.discover-owned')
		badge.classList.toggle('d-none', entry.filesInVault === 0)
		badge.classList.toggle('text-bg-success', entry.owned)
		badge.classList.toggle('text-bg-info', !entry.owned)
		badge.textContent = entry.fileCount > 1 ? `${entry.filesInVault} of ${entry.fileCount} ZIPs in Vault` :
			entry.owned ? 'Already in Vault' : `${entry.filesInVault} ${entry.filesInVault === 1 ? 'ZIP' : 'ZIPs'} in Vault`
		row.querySelector('.discover-byline').textContent = entry.published === null
			? entry.creator
			: `${entry.creator} · ${dateFormat.format(entry.published)}`
		const button = row.querySelector('.discover-open')
		button.setAttribute('aria-label', `Open ${entry.title} on itch.io`)
		button.addEventListener('click', () => window.discover_IPC.openProject(entry.url))
		const importButton = row.querySelector('.discover-import')
		importButton.disabled = list.dataset.importing === 'true'
		importButton.setAttribute('aria-label', `Import local ZIP for ${entry.title}`)
		importButton.addEventListener('click', () => { void importZIP(entry, false) })
		const moreButton = row.querySelector('.discover-more')
		moreButton.disabled = importButton.disabled
		moreButton.setAttribute('aria-label', `More actions for ${entry.title}`)
		const downloadButton = row.querySelector('.discover-download')
		showDiscoveryFileInfo(row, entry.zipSizes, fileInfoCache.get(entry.url), importButton.disabled)
		downloadButton.setAttribute('aria-label', `Download ${entry.title} to Vault`)
		downloadButton.addEventListener('click', () => { void importZIP(entry, true) })
		return row
	}

	function setImporting(active) {
		list.dataset.importing = String(active)
		for ( const button of list.querySelectorAll('.discover-import, .discover-download:not([data-external-only]), .discover-more') ) {
			button.disabled = active
		}
	}

	function showImportStatus(message, kind = 'info') {
		importStatus.className = `alert alert-${kind} mt-2 mb-0${message === '' ? ' d-none' : ''}`
		importStatus.textContent = message
	}

	function downloadChoice(upload) {
		const label = document.createElement('label')
		label.className = 'd-flex align-items-start gap-2 border rounded p-2'
		const input = document.createElement('input')
		input.className = 'form-check-input flex-shrink-0'
		input.type = 'checkbox'
		input.value = upload.id
		const text = document.createElement('span')
		text.className = 'text-break'
		text.textContent = upload.name
		const detail = document.createElement('small')
		detail.className = 'd-block text-body-secondary'
		detail.textContent = `${upload.size ?? 'Size unavailable'} · ${upload.owned ? 'In Vault' : 'Not in Vault'}`
		text.append(detail)
		label.append(input, text)
		return label
	}

	function chooseZIPs(entry, uploads) {
		document.getElementById('discoverZIPProject').textContent = entry.title
		choices.replaceChildren(...uploads.map((upload) => downloadChoice(upload)))
		confirmDownload.disabled = true
		picker.returnValue = 'cancel'
		return new Promise((resolve) => {
			picker.addEventListener('close', () => {
				const selected = [...choices.querySelectorAll('input:checked')].map((input) => input.value)
				resolve(picker.returnValue === 'download' && selected.length !== 0 ? selected : null)
			}, { once : true })
			picker.showModal()
		})
	}

	function toggleTransfer(active) {
		transfer.classList.toggle('d-none', !active)
		transfer.classList.toggle('d-flex', active)
		cancelDownload.disabled = false
		progress.removeAttribute('value')
	}

	async function requestZIPs(url, uploadIds = null) {
		toggleTransfer(true)
		try {
			return await window.discover_IPC.downloadZIP(url, uploadIds)
		} finally {
			toggleTransfer(false)
		}
	}

	async function downloadZIPs(entry) {
		showImportStatus(`Looking for public ZIPs for ${entry.title}…`)
		const result = await requestZIPs(entry.url)
		if ( !result.choices ) { return result }
		showImportStatus('')
		const uploadIds = await chooseZIPs(entry, result.choices)
		if ( uploadIds === null ) { return null }
		showImportStatus('Preparing the selected ZIPs…')
		return requestZIPs(entry.url, uploadIds)
	}

	function showDownloadResults({ canceled, failed, saved }) {
		const heading = canceled ? 'Download canceled.' : 'Download finished.'
		showImportStatus(`${heading} ${saved.length} saved to the Vault, ${failed.length} failed.`,
			failed.length !== 0 ? 'warning' : canceled ? 'secondary' : 'success')
		const rows = [
			...saved.map(({ fileName, version }) => `Saved ${fileName} (version ${version}).`),
			...failed.map(({ name, error : reason }) => `${name} could not be saved. ${reason}`),
		]
		downloadResults.replaceChildren(...rows.map((message) => {
			const row = document.createElement('li')
			row.className = 'list-group-item text-break'
			row.textContent = message
			return row
		}))
		downloadResults.classList.toggle('d-none', rows.length === 0)
		if ( !canceled && failed.length === 0 && saved.length !== 0 ) { window.taskCompletion.play({ ok : true }) }
	}

	async function importZIP(entry, useDownload) {
		if ( list.dataset.importing === 'true' ) { return }
		setImporting(true)
		downloadResults.classList.add('d-none')
		if ( !useDownload ) { showImportStatus(`Choose the downloaded ZIP for ${entry.title}. The Vault will verify and save it after selection.`) }
		try {
			const result = useDownload ? await downloadZIPs(entry) : await window.discover_IPC.importZIP(entry.url)
			if ( result === null ) {
				showImportStatus('')
			} else if ( result.error ) {
				showImportStatus(`Could not import ${entry.title}. ${result.error}`, 'warning')
			} else if ( useDownload ) {
				showDownloadResults(result)
			} else {
				showImportStatus(`Saved ${result.fileName} (version ${result.version}) to the Vault with its itch.io link.`, 'success')
				refreshOwnership()
			}
		} catch (err) {
			showImportStatus(`Could not import ${entry.title}. ${err.message}`, 'warning')
		} finally {
			setImporting(false)
			if ( useDownload ) { refreshOwnership() }
		}
	}

	function render() {
		const query = search.value.trim().toLocaleLowerCase()
		const shown = entries.filter((entry) =>
			(!hideOwned.checked || !entry.owned) && `${entry.title} ${entry.creator}`.toLocaleLowerCase().includes(query))
		if ( sort.value === 'name' ) { shown.sort((left, right) => nameOrder.compare(left.title, right.title)) }
		const rows = document.createDocumentFragment()
		fileInfoObserver.disconnect()
		visibleFileInfo.clear()
		for ( const entry of shown ) {
			const row = listingNode(entry)
			rows.append(row)
			if ( !fileInfoCache.has(entry.url) ) {
				fileInfoObserver.observe(row)
			}
		}
		list.replaceChildren(rows)
		if ( refresh.disabled ) { return }
		status.textContent = entries.length === 0 ? 'No listings loaded.' :
			(shown.length === 0 ? 'No listings match your filters.' : `Showing ${shown.length} of ${entries.length} listings.`)
	}

	function setLoading(isLoading) {
		refresh.disabled = isLoading
		if ( isLoading ) {
			list.setAttribute('aria-busy', 'true')
		} else {
			list.removeAttribute('aria-busy')
		}
	}

	function updateRefreshedDate(refreshedAt) {
		updated.textContent = refreshedAt === null ? '' : `Last refreshed ${timeFormat.format(refreshedAt)}`
	}

	async function load(force = false) {
		if ( refresh.disabled ) { return }
		const refreshingFeed = force || updated.textContent === ''
		setLoading(true)
		if ( refreshingFeed ) { status.textContent = 'Checking itch.io…' }
		try {
			const result = await window.discover_IPC.list(force)
			entries = result.entries
			if ( force && result.error === null ) { fileInfoCache = new Map() }
			updateRefreshedDate(result.refreshedAt)
			if ( refreshingFeed || result.error !== null ) {
				error.textContent = result.error === null ? '' : `Could not refresh listings. ${result.error}`
				error.classList.toggle('d-none', result.error === null)
			}
		} catch (err) {
			error.textContent = `Could not load discovery listings. ${err.message}`
			error.classList.remove('d-none')
		} finally {
			setLoading(false)
			render()
			if ( ownershipChanged ) {
				ownershipChanged = false
				refreshOwnership()
			}
		}
	}

	function refreshOwnership() {
		if ( refresh.disabled ) { ownershipChanged = true; return }
		if ( entries.length !== 0 ) { void load() }
	}

	search.addEventListener('input', render)
	sort.addEventListener('change', render)
	hideOwned.addEventListener('change', render)
	refresh.addEventListener('click', () => { void load(true) })
	picker.addEventListener('keydown', (event) => {
		if ( event.key === 'Escape' ) { event.stopPropagation() }
	})
	choices.addEventListener('change', () => { confirmDownload.disabled = choices.querySelector('input:checked') === null })
	cancelDownload.addEventListener('click', () => {
		cancelDownload.disabled = true
		showImportStatus('Canceling. A ZIP already being saved may finish.')
		window.discover_IPC.cancelDownload()
	})
	window.discover_IPC.receive('discover:downloadProgress', ({ current, downloaded, name, stage, totalBytes, totalFiles }) => {
		if ( cancelDownload.disabled ) { return }
		const file = `${current} of ${totalFiles} · ${name}`
		if ( stage === 'prepare' ) {
			progress.removeAttribute('value')
			showImportStatus(`Preparing ${file}…`)
		} else if ( stage === 'download' ) {
			if ( totalBytes > 0 ) {
				progress.value = 100 * downloaded / totalBytes
				showImportStatus(`Downloading ${file} · ${formatDiscoveryMiB(downloaded)} of ${formatDiscoveryMiB(totalBytes)}`)
			} else {
				showImportStatus(`Downloading ${file} · ${formatDiscoveryMiB(downloaded)}`)
			}
		} else if ( stage === 'verify' ) {
			progress.value = 100
			showImportStatus(`Checking and saving ${file} to the Vault…`)
		}
	})
	window.discover_IPC.receive('settings:sourceChanged', refreshOwnership)
	window.i18n.receive('i18n:refresh', refreshTooltips)
	window.addEventListener('focus', refreshOwnership)
	void refreshTooltips()
	void load()
})
