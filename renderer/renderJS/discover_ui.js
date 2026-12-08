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
	const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle : 'medium' })
	const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle : 'medium', timeStyle : 'short' })
	const nameOrder = new Intl.Collator(undefined, { numeric : true, sensitivity : 'base' })
	let entries = []
	let ownershipChanged = false

	function listingNode(entry) {
		const row = template.content.firstElementChild.cloneNode(true)
		row.querySelector('.discover-title').textContent = entry.title
		row.querySelector('.discover-owned').classList.toggle('d-none', !entry.owned)
		row.querySelector('.discover-byline').textContent = entry.published === null
			? entry.creator
			: `${entry.creator} · ${dateFormat.format(entry.published)}`
		const button = row.querySelector('.discover-open')
		button.setAttribute('aria-label', `Open ${entry.title} on itch.io`)
		button.addEventListener('click', () => window.discover_IPC.openProject(entry.url))
		const importButton = row.querySelector('.discover-import')
		importButton.disabled = list.dataset.importing === 'true'
		importButton.setAttribute('aria-label', `Import ${entry.title} to Vault`)
		importButton.addEventListener('click', () => { void importZIP(entry) })
		return row
	}

	function setImporting(active) {
		list.dataset.importing = String(active)
		for ( const button of list.querySelectorAll('.discover-import') ) { button.disabled = active }
	}

	function showImportStatus(message, kind = 'info') {
		importStatus.className = `alert alert-${kind} mt-2 mb-0${message === '' ? ' d-none' : ''}`
		importStatus.textContent = message
	}

	async function importZIP(entry) {
		if ( list.dataset.importing === 'true' ) { return }
		setImporting(true)
		showImportStatus(`Choose the downloaded ZIP for ${entry.title}. The Vault will verify and save it after selection.`)
		try {
			const result = await window.discover_IPC.importZIP(entry.url)
			if ( result === null ) {
				showImportStatus('')
			} else if ( result.error ) {
				showImportStatus(`Could not import ${entry.title}. ${result.error}`, 'warning')
			} else {
				showImportStatus(`Saved ${result.fileName} (version ${result.version}) to the Vault with its itch.io link.`, 'success')
				refreshOwnership()
			}
		} catch (err) {
			showImportStatus(`Could not import ${entry.title}. ${err.message}`, 'warning')
		} finally {
			setImporting(false)
		}
	}

	function render() {
		const query = search.value.trim().toLocaleLowerCase()
		const shown = entries.filter((entry) =>
			(!hideOwned.checked || !entry.owned) && `${entry.title} ${entry.creator}`.toLocaleLowerCase().includes(query))
		if ( sort.value === 'name' ) { shown.sort((left, right) => nameOrder.compare(left.title, right.title)) }
		const rows = document.createDocumentFragment()
		for ( const entry of shown ) { rows.append(listingNode(entry)) }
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
	window.discover_IPC.receive('settings:sourceChanged', refreshOwnership)
	window.addEventListener('focus', refreshOwnership)
	void load()
})
