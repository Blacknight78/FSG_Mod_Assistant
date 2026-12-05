/*  _______           __ _______               __         __   
   |   |   |.-----.--|  |   _   |.-----.-----.|__|.-----.|  |_ 
   |       ||  _  |  _  |       ||__ --|__ --||  ||__ --||   _|
   |__|_|__||_____|_____|___|___||_____|_____||__||_____||____|
   (c) 2022-present FSG Modding.  MIT License. */

// Main Window UI

/* global bootstrap, DATA, MA, StateManager */

const rendererStartupStartedAt = performance.now()
let pendingModListPayload = null
let modListProcessTimer = null
let modListProcessPromise = null
let currentVaultScanReport = null
let visibleVaultScanReportRows = 100

function logRendererPerformance(label, startedAt, extraDetail = '') {
	const detailText = extraDetail === '' ? '' : ` ${extraDetail}`
	window.main_IPC.performance(`${label} took ${(performance.now() - startedAt).toFixed(1)} ms${detailText}`)
}

function scheduleModListProcess() {
	if ( modListProcessTimer !== null || modListProcessPromise !== null ) { return }

	modListProcessTimer = setTimeout(() => {
		modListProcessTimer = null
		const modCollect = pendingModListPayload
		pendingModListPayload = null
		if ( modCollect === null ) { return }

		const startedAt = performance.now()
		modListProcessPromise = window.state.updateFromData(modCollect)
			.then(() => {
				logRendererPerformance('Main renderer mods:list', startedAt)
			})
			.catch((err) => {
				window.main_IPC.performance(`Main renderer mods:list failed ${err.message}`)
			})
			.finally(() => {
				modListProcessPromise = null
				if ( pendingModListPayload !== null ) { scheduleModListProcess() }
			})
	}, 75)
}

// MARK: async events
window.operations.receive('select:invert', () => {
	if ( ! window.state.files.flags.isRunning ) { window.state.select.invert() }
	else { window.state.files.key_invert() }
})

window.operations.receive('select:none', () => {
	if ( ! window.state.files.flags.isRunning ) { window.state.select.none() }
	else { window.state.files.key_none() }
})

window.operations.receive('select:all', () => {
	if ( ! window.state.files.flags.isRunning ) { window.state.select.all() }
	else { window.state.files.key_all() }
})

window.main_IPC.receive('select:list', (list) => {
	const tableID = list[0].split('--')[0]
	window.state.colToggle(tableID, true)
	window.state.track.selected = new Set(list)
	window.state.forceSelectOnly()
	window.state.doDisplay('select:list')
	window.state.colScroll(tableID)
})

window.main_IPC.receive('select:withText', (list, text) => {
	const tableID = list.split('--')[0]
	window.state.colToggle(tableID, true)
	window.state.track.selected = new Set([list])
	window.state.filter.findForce(text)
	window.state.colScroll(tableID)
})

window.main_IPC.receive('mods:list', (modCollect) => {
	pendingModListPayload = modCollect
	scheduleModListProcess()
})
window.main_IPC.receive('mods:site', (mod) => {
	window.state.action.openModInfo(mod)
})

window.main_IPC.receive('app:closeBlocked', (payload = {}) => {
	const modalNode = MA.byId('app_close_guard_modal')
	const blockerList = MA.byId('appCloseGuardBlockers')
	const closeButton = MA.byId('appCloseGuardCloseAnyway')
	if ( modalNode === null || blockerList === null || closeButton === null ) { return }

	const blockers = Array.isArray(payload.blockers) && payload.blockers.length !== 0 ? payload.blockers : ['Background task']
	blockerList.replaceChildren()
	for ( const blocker of blockers ) {
		const item = document.createElement('li')
		item.textContent = blocker
		blockerList.appendChild(item)
	}

	closeButton.disabled = false
	closeButton.onclick = async () => {
		closeButton.disabled = true
		try {
			await window.main_IPC.closeApplicationAnyway()
		} catch (err) {
			window.main_IPC.performance(`Close anyway failed ${err.message}`)
			closeButton.disabled = false
		}
	}
	bootstrap.Modal.getOrCreateInstance(modalNode, { backdrop : 'static' }).show()
})

window.showAppNotice = (message, title = 'FSG Mod Assistant', report = null) => {
	const modalNode = MA.byId('app_notice_modal')
	const titleNode = MA.byId('appNoticeTitle')
	const messageNode = MA.byId('appNoticeMessage')
	const reportButton = MA.byId('appNoticeReportButton')
	if ( modalNode === null || titleNode === null || messageNode === null ) { return }
	titleNode.textContent = title
	messageNode.textContent = message
	currentVaultScanReport = Array.isArray(report?.rows) && report.rows.length !== 0 ? report : null
	visibleVaultScanReportRows = 100
	if ( reportButton !== null ) { reportButton.classList.toggle('d-none', currentVaultScanReport === null) }
	bootstrap.Modal.getOrCreateInstance(modalNode).show()
}

window.main_IPC.receive('app:notice', (payload = {}) => {
	window.showAppNotice(payload.message ?? '', payload.title ?? 'FSG Mod Assistant', payload.report ?? null)
})

function renderVaultScanReport() {
	const search = MA.byId('vaultScanReportSearch')
	const outcome = MA.byId('vaultScanReportOutcome')
	const rowsNode = MA.byId('vaultScanReportRows')
	const countNode = MA.byId('vaultScanReportCount')
	const emptyNode = MA.byId('vaultScanReportEmpty')
	const moreButton = MA.byId('vaultScanReportMore')
	const summary = MA.byId('vaultScanReportSummary')
	if ( search === null || outcome === null || rowsNode === null || countNode === null || emptyNode === null || currentVaultScanReport === null ) { return }
	const query = search.value.trim().toLocaleLowerCase()
	const filtered = currentVaultScanReport.rows.filter((row) => {
		const matchesOutcome = outcome.value === '' || row.outcome === outcome.value
		const searchable = [row.file, row.collection, row.outcome, row.detail].filter((value) => typeof value === 'string').join(' ').toLocaleLowerCase()
		return matchesOutcome && (query === '' || searchable.includes(query))
	})
	rowsNode.replaceChildren()
	for ( const row of filtered.slice(0, visibleVaultScanReportRows) ) {
		const item = document.createElement('li')
		item.className = 'list-group-item'
		const header = document.createElement('div')
		header.className = 'd-flex justify-content-between align-items-start gap-3'
		const file = document.createElement('strong')
		file.textContent = row.file ?? 'Unknown file'
		const badge = document.createElement('span')
		badge.className = `badge ${row.outcome === 'Error' ? 'text-bg-danger' : row.outcome === 'Skipped' ? 'text-bg-secondary' : 'text-bg-success'}`
		badge.textContent = row.outcome ?? 'Unknown'
		header.append(file, badge)
		const collection = document.createElement('div')
		collection.className = 'small text-body-secondary mt-1'
		collection.textContent = row.collection ?? currentVaultScanReport.collection ?? ''
		const detail = document.createElement('div')
		detail.className = 'mt-1'
		detail.textContent = row.detail ?? ''
		item.append(header, collection, detail)
		rowsNode.appendChild(item)
	}
	countNode.textContent = `Showing ${Math.min(filtered.length, visibleVaultScanReportRows)} of ${filtered.length} matching entries (${currentVaultScanReport.rows.length} total).`
	if ( summary !== null ) { summary.textContent = `${currentVaultScanReport.collection ?? 'Collection'} · ${currentVaultScanReport.rows.length} scan entries` }
	emptyNode.classList.toggle('d-none', filtered.length !== 0)
	if ( moreButton !== null ) { moreButton.classList.toggle('d-none', filtered.length <= visibleVaultScanReportRows) }
}

MA.byId('appNoticeReportButton')?.addEventListener('click', () => {
	const notice = MA.byId('app_notice_modal')
	const reportModal = MA.byId('vaultScanReportModal')
	if ( notice === null || reportModal === null || currentVaultScanReport === null ) { return }
	const search = MA.byId('vaultScanReportSearch')
	const outcome = MA.byId('vaultScanReportOutcome')
	if ( search !== null ) { search.value = '' }
	if ( outcome !== null ) { outcome.value = '' }
	visibleVaultScanReportRows = 100
	renderVaultScanReport()
	bootstrap.Modal.getOrCreateInstance(notice).hide()
	window.setTimeout(() => bootstrap.Modal.getOrCreateInstance(reportModal).show(), 350)
})

MA.byId('vaultScanReportSearch')?.addEventListener('input', () => { visibleVaultScanReportRows = 100; renderVaultScanReport() })
MA.byId('vaultScanReportOutcome')?.addEventListener('change', () => { visibleVaultScanReportRows = 100; renderVaultScanReport() })
MA.byId('vaultScanReportMore')?.addEventListener('click', () => { visibleVaultScanReportRows += 100; renderVaultScanReport() })

let appConfirmQueue = Promise.resolve()
window.main_IPC.receive('app:confirmRequest', (payload = {}) => {
	appConfirmQueue = appConfirmQueue.then(async () => {
		const confirmed = await showAppConfirm(payload)
		return window.main_IPC.confirmResponse({ confirmed, id : payload.id })
	}).catch(() => window.showAppNotice('Could not respond to the confirmation.'))
})

function showAppConfirm(payload) {
	const modalNode = MA.byId('app_confirm_modal')
	const titleNode = MA.byId('appConfirmTitle')
	const subtitleNode = MA.byId('appConfirmSubtitle')
	const messageNode = MA.byId('appConfirmMessage')
	const okButton = MA.byId('appConfirmOk')
	const cancelButton = MA.byId('appConfirmCancel')
	const closeButton = MA.byId('appConfirmClose')
	if ( modalNode === null || titleNode === null || subtitleNode === null || messageNode === null || okButton === null || cancelButton === null || closeButton === null ) { return false }

	const modal = bootstrap.Modal.getOrCreateInstance(modalNode, { backdrop : 'static' })
	let confirmed = false

	titleNode.textContent = payload.title ?? 'Confirm action'
	subtitleNode.textContent = payload.subtitle ?? 'FSG Mod Assistant'
	messageNode.textContent = payload.message ?? ''
	okButton.textContent = payload.okText ?? 'OK'
	cancelButton.textContent = payload.cancelText ?? 'Cancel'
	cancelButton.hidden = payload.hideCancel === true
	okButton.className = `btn btn-lg ${payload.okClass ?? 'btn-primary'}`
	okButton.onclick = () => {
		confirmed = true
		modal.hide()
	}
	return new Promise((resolve) => {
		modalNode.addEventListener('shown.bs.modal', () => {
			const defaultButton = payload.focusCancel === true && !cancelButton.hidden ? cancelButton : okButton
			defaultButton.focus({ preventScroll : true })
		}, { once : true })
		modalNode.addEventListener('hidden.bs.modal', () => {
			okButton.onclick = null
			cancelButton.hidden = false
			resolve(confirmed)
		}, { once : true })
		modal.show()
	})
}

window.main_IPC.receive('update:rollbackProgress', window.OperationProgress.rollbackStage)
window.addEventListener('focus', () => { void window.state?.refreshModVersionBadges() })

function modIssueFiles(code, fileDetail) {
	const largeFileTypes = {
		PERF_DDS_TOO_BIG    : '.dds',
		PERF_GDM_TOO_BIG    : '.gdm',
		PERF_I3D_TOO_BIG    : '.i3d.cache',
		PERF_SHAPES_TOO_BIG : '.shapes',
		PERF_XML_TOO_BIG    : '.xml',
	}
	if ( Object.hasOwn(largeFileTypes, code) ) {
		return (fileDetail.tooBigFiles ?? []).filter((name) =>
			typeof name === 'string' && name.toLowerCase().endsWith(largeFileTypes[code]))
	}
	if ( code === 'PERF_SPACE_IN_FILE' ) { return fileDetail.spaceFiles ?? [] }
	if ( code === 'PNG_TEXTURE' ) { return fileDetail.pngTexture ?? [] }
	if ( code === 'PERF_HAS_EXTRA' ) { return fileDetail.extraFiles ?? [] }
	return []
}

async function modIssueFindings(mod, missingDependencies, bindingConflicts) {
	const codes = [...new Set((mod.issues ?? []).filter((code) => typeof code === 'string' && code !== ''))]
	const findings = await Promise.all(codes.map(async (code) => {
		const key = code.toLowerCase()
		const translated = await window.i18n.get(key).catch(() => null)
		const description = translated?.entry
		const details = modIssueFiles(code, mod.fileDetail).filter((value) => typeof value === 'string' && value !== '')
		if ( code === 'FILE_ERROR_LIKELY_COPY' && typeof mod.fileDetail.copyName === 'string' && mod.fileDetail.copyName !== '' ) {
			const extension = mod.fileDetail.isFolder ? '' : '.zip'
			details.push(`Suggested filename: ${mod.fileDetail.copyName}${extension}`)
		}
		return {
			details,
			message : description && description !== `__${key}__` ?
				DATA.unescapeText(description) : `The scanner reported ${code}. No description is available for this issue.`,
		}
	}))
	if ( missingDependencies.length !== 0 ) {
		findings.push({ details : missingDependencies, message : 'Required mods are missing from this collection.' })
	}
	for ( const [binding, mods] of Object.entries(bindingConflicts) ) {
		const keys = (binding.split('--')[1] ?? binding).split(' ')
			.map((key) => key.replace(/^KEY_/u, '')).join(' + ')
		findings.push({ details : mods, message : `Possible key binding conflict on ${keys} with these mods.` })
	}
	return findings
}

window.showModIssueReport = async ({ mod, title, missingDependencies, bindingConflicts }, trigger) => {
	const node = MA.byId('mod_issue_report_modal')
	if ( node.classList.contains('show') ) { return }
	const modal = bootstrap.Modal.getOrCreateInstance(node)
	const list = document.createElement('ul')
	list.className = 'list-group mb-0'
	MA.byIdText('modIssueReportMod', title)
	MA.byIdText('modIssueReportFile', mod.fileDetail.fullPath?.split(/[\\/]/u).at(-1) ?? mod.fileDetail.shortName)
	const body = document.createElement('div')
	body.textContent = 'Loading scan findings…'
	MA.byId('modIssueReportFindings').replaceChildren(body)
	node.addEventListener('hidden.bs.modal', () => { trigger?.focus() }, { once : true })
	modal.show(trigger)
	const findings = await modIssueFindings(mod, missingDependencies, bindingConflicts)
	if ( !body.isConnected || !node.classList.contains('show') ) { return }
	for ( const finding of findings ) {
		const item = document.createElement('li')
		item.className = 'list-group-item text-break'
		item.textContent = finding.message
		if ( finding.details.length !== 0 ) {
			const details = document.createElement('ul')
			details.className = 'small text-body-secondary mt-2 mb-0'
			for ( const value of finding.details ) {
				const detail = document.createElement('li')
				detail.textContent = value
				details.append(detail)
			}
			item.append(details)
		}
		list.append(item)
	}
	if ( findings.length === 0 ) { body.textContent = 'The current scan has no specific findings for this mod.' }
	else { body.replaceChildren(list) }
}

window.showRollbackPicker = async (modID, modTitle, trigger) => {
	const node = MA.byId('rollback_picker_modal')
	if ( node.classList.contains('show') ) { return }
	const modal = bootstrap.Modal.getOrCreateInstance(node)
	const form = MA.byId('rollbackPickerForm')
	const versions = MA.byId('rollbackPickerVersion')
	const restore = MA.byId('rollbackPickerRestore')
	MA.byIdText('rollbackPickerMod', modTitle)
	MA.byIdText('rollbackPickerCurrent', '')
	MA.byIdText('rollbackPickerStatus', 'Loading available versions…')
	versions.replaceChildren(new Option('Choose a version', ''))
	versions.disabled = true
	restore.disabled = true
	restore.textContent = 'Confirm'

	const picker = { open : true, selected : null }
	const selection = new Promise((resolve) => {
		versions.onchange = () => {
			const option = versions.selectedOptions[0]
			restore.disabled = versions.value === ''
			restore.textContent = option.dataset.kind === 'update' ? 'Install update' : 'Restore version'
		}
		form.onsubmit = (event) => {
			event.preventDefault()
			if ( restore.disabled ) { return }
			picker.selected = { id : versions.value, kind : versions.selectedOptions[0].dataset.kind }
			modal.hide()
		}
		node.addEventListener('hidden.bs.modal', () => {
			picker.open = false
			form.onsubmit = null
			versions.onchange = null
			trigger?.focus()
			resolve(picker.selected)
		}, { once : true })
		modal.show(trigger)
	})
	window.main_IPC.rollbackChoices(modID).then(({ currentVersion, choices }) => {
		if ( !picker.open ) { return }
		MA.byIdText('rollbackPickerCurrent', currentVersion ? `Installed version ${currentVersion}` : '')
		const groups = { rollback : document.createElement('optgroup'), update : document.createElement('optgroup') }
		groups.rollback.label = 'Older backups'
		groups.update.label = 'Newer Vault versions'
		for ( const { id, kind, timestamp, version } of choices ) {
			const date = timestamp ? new Date(timestamp).toLocaleString() : ''
			const option = new Option(date ? `Version ${version} (${date})` : `Version ${version}`, id)
			option.dataset.kind = kind
			groups[kind].append(option)
		}
		for ( const group of Object.values(groups) ) {
			if ( group.children.length !== 0 ) { versions.append(group) }
		}
		versions.disabled = choices.length === 0
		MA.byIdText('rollbackPickerStatus', choices.length === 0 ? 'There are no other versions available for this mod.' : '')
	}).catch(() => {
		if ( picker.open ) { MA.byIdText('rollbackPickerStatus', 'Could not load the available versions. Close this dialog and try again.') }
	})
	const selected = await selection
	if ( selected !== null ) {
		await window.OperationProgress.runRollback(
			() => window.main_IPC.restoreRollbackChoice({ modID, id : selected.id }),
			selected.kind
		)
	}
}

// MARK: Loader Overlay
window.main_IPC.receive('loading:show',     () => { window.state.loader.show() })
window.main_IPC.receive('loading:hide',     () => { window.state.loader.hide() })
window.main_IPC.receive('loading:download', () => { window.state.loader.startDownload() })
window.main_IPC.receive('loading:noCount',  () => { window.state.loader.hideCount() })
window.main_IPC.receive('loading:titles',   (main, sub, cancel) => { window.state.loader.updateText(main, sub, cancel) })
window.main_IPC.receive('loading:total',    (count, inMB) => { window.state.loader.updateTotal(count, inMB) })
window.main_IPC.receive('loading:current',  (count, inMB) => { window.state.loader.updateCount(count, inMB) })


//MARK: top bar event
function topBarHandlers() {
	MA.byIdEventIfExists('bottomBar-debug',    () => { window.main_IPC.dispatch('debug') })
	MA.byIdEventIfExists('topBar-about',       () => { window.main_IPC.dispatch('about') })
	MA.byIdEventIfExists('topBar-launch',      () => { window.state.action.launchGame() })
	MA.byIdEventIfExists('topBar-preferences', () => { window.state.prefs.open() })
	MA.byIdEventIfExists('topBar-update',      () => { window.main_IPC.updateApplication() })
	MA.byIdEventIfExists('appVersionLink',     () => { window.main_IPC.openReleasePage() })
}

//MARK: side bar event
function sideBarHandlers() {
	MA.byIdEventIfExists('offcanvasVersionClose', () => {
		bootstrap.Offcanvas.getOrCreateInstance(MA.byId('offcanvas-version')).hide()
	})
}
// MARK: top UI event
function topUIHandlers() {
	MA.byIdEventIfExists('modSortOrder', () => { window.state.changeSort() }, 'change')
	MA.byIdEventIfExists('modFindType',  () => { window.state.filter.findType()}, 'change')
	MA.byIdEventIfExists('filter_input', () => { window.main_IPC.contextInput() }, 'contextmenu')
	MA.byIdEventIfExists('filter_input', () => { window.state.filter.findTerm() }, 'input')
	MA.byIdEventIfExists('filter_input', () => { window.state.filter.findTerm() }, 'blur')
	MA.byIdEventIfExists('filter_clear', () => { window.state.filter.findClear() }, 'click')

	MA.byIdEventIfExists('folderAddButton',    () => { window.main_IPC.folder.add() })
	MA.byIdEventIfExists('folderEditButton',   () => { window.main_IPC.folder.edit() })
	MA.byIdEventIfExists('folderReloadButton', () => { window.main_IPC.folder.reload() })
	MA.byIdEventIfExists('keybindReviewButton', () => {
		const selected = window.state.track.openCollection ?? MA.byIdValue('collectionSelect')?.replace('collection--', '') ?? ''
		if ( selected !== '' && selected !== '0' && selected !== '999' ) { window.main_IPC.dispatchKeybindReview(selected) }
		else { window.showAppNotice('Open a collection first, then choose Keybind review.', 'Keybind review') }
	})
	MA.byIdEventIfExists('modHubDownloaderButton', () => { window.main_IPC.dispatch('modhub_downloader') })
	MA.byIdEventIfExists('batchDisableSelected', () => { window.state.action.disableSelectedMods() })
	MA.byIdEventIfExists('batchEnableSelected',  () => { window.state.action.enableSelectedMods() })
	MA.byIdEventIfExists('disabledOnlyToggle',   () => { window.state.toggleDisabledOnly() })
	MA.byIdEventIfExists('advancedFilterToggle', () => { window.state.toggleAdvancedFilters() })
	MA.byIdEventIfExists('advancedFilterClose',  () => { window.state.toggleAdvancedFilters(false) })
	MA.byIdEventIfExists('tagRequiredAnyToggle', () => { window.state.toggleRequiredTagMode() }, 'change')
	MA.byIdEventIfExists('tagFilterHelpToggle',  () => { window.state.toggleTagFilterHelp() })

	MA.byIdEventIfExists('collectButtonActive',   () => { window.state.action.collectActive() })
	MA.byIdEventIfExists('collectButtonInActive', () => { window.state.action.collectInActive() })
}

function popUIHandlers() {
	MA.byIdEventIfExists('loadOverlay_downloadCancelButton', () => { window.state.loader.completionCancelled = true; window.main_IPC.cancelDownload() })
	MA.byIdEventIfExists('mismatchLaunchIgnore', () => { window.state.action.launchGame_IGNORE() })
	MA.byIdEventIfExists('mismatchLaunchFix',    () => { window.state.action.launchGame_FIX() })
	MA.byIdEventIfExists('collectionReadinessContinue', () => { window.state.action.launchGame_CONTINUE() })
	MA.byIdEventIfExists('collectionReadinessSelectMissingDependencies', () => { window.state.action.selectMissingDependencyMods() })
	MA.byIdEventIfExists('gameLogIssuesDisable', () => { window.state.action.disableGameLogIssueMods() })
	MA.byIdEventIfExists('gameLogIssuesSelect', () => { window.state.action.selectGameLogIssueMods() })
	MA.byIdEventIfExists('disabledModsRestoreSelected', () => { window.state.action.restoreSelectedDisabledMods() })

	MA.byIdEventIfExists('mod_info_input',  () => { window.main_IPC.contextInput() }, 'contextmenu')
	MA.byIdEventIfExists('mod_info_button', () => { window.state.action.setModInfo() })

	MA.byIdEventIfExists('prefOverlay-debug',    () => { window.main_IPC.dispatch('debug') })
}

// MARK: On Load
window.addEventListener('DOMContentLoaded', () => {
	logRendererPerformance('Main renderer DOMContentLoaded', rendererStartupStartedAt)
	const stateStartedAt = performance.now()
	window.state = new StateManager()
	logRendererPerformance('Main renderer StateManager construction', stateStartedAt)

	const handlersStartedAt = performance.now()
	topBarHandlers()
	sideBarHandlers()
	topUIHandlers()
	popUIHandlers()
	logRendererPerformance('Main renderer event binding', handlersStartedAt)

	window.addEventListener('hidden.bs.collapse', () => { window.state.select.none() })
	window.addEventListener('shown.bs.collapse',  () => { window.state.select.none() })

	setInterval(() => { window.state.updateState() }, 5000)
	requestAnimationFrame(() => {
		logRendererPerformance('Main renderer first animation frame', rendererStartupStartedAt)
	})
})


window.addEventListener('beforeunload', (e) => {
	if ( MA.byId('prefcanvas').classList.contains('show') ) {
		window.state.prefs.overlay.hide()
		e.preventDefault()
	} else if ( MA.byId('fileOpCanvas').classList.contains('show') ) {
		if ( window.state.files.flags.isRunning === true && window.state.files.feedback.classList.contains('d-none') === false ) {
			window.state.files.overlay.collapse()
		} else {
			window.state.files.overlay.hide()
		}
		e.preventDefault()
	}
})
