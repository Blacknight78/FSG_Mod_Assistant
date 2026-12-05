/* global bootstrap */

window.OperationProgress = (() => {
	let dialog = null
	let running = false

	function createDialog() {
		const template = document.createElement('template')
		template.innerHTML = `
			<div class="modal" tabindex="-1" aria-labelledby="operationProgressTitle" aria-describedby="operationProgressStatus">
				<div class="modal-dialog modal-dialog-centered">
					<div class="modal-content">
						<div class="modal-header">
							<h2 class="h5 modal-title" id="operationProgressTitle"></h2>
						</div>
						<div class="modal-body">
							<div class="d-flex align-items-start gap-3">
								<span class="spinner-border spinner-border-sm mt-1 flex-shrink-0" data-spinner aria-hidden="true"></span>
								<div class="text-break" id="operationProgressStatus" role="status" aria-atomic="true"></div>
							</div>
							<div class="small text-body-secondary mt-2" data-detail></div>
						</div>
						<div class="modal-footer d-none">
							<button class="btn btn-primary" type="button" data-bs-dismiss="modal">Done</button>
						</div>
					</div>
				</div>
			</div>`
		const node = template.content.firstElementChild
		node.addEventListener('hide.bs.modal', (event) => {
			if ( running ) { event.preventDefault() }
		})
		document.body.append(node)
		return {
			detail  : node.querySelector('[data-detail]'),
			done    : node.querySelector('.modal-footer button'),
			footer  : node.querySelector('.modal-footer'),
			modal   : bootstrap.Modal.getOrCreateInstance(node, { backdrop : 'static' }),
			spinner : node.querySelector('[data-spinner]'),
			status  : node.querySelector('#operationProgressStatus'),
			title   : node.querySelector('#operationProgressTitle'),
		}
	}

	function setStatus(message, detail = '') {
		dialog.status.textContent = message
		dialog.detail.textContent = detail
	}

	function start(title, message = '') {
		if ( running ) { return false }
		dialog ??= createDialog()
		running = true
		dialog.title.textContent = title
		dialog.spinner.classList.remove('d-none')
		dialog.footer.classList.add('d-none')
		setStatus(message)
		dialog.modal.show()
		return true
	}

	function finish(title, message, detail = '') {
		running = false
		dialog.title.textContent = title
		setStatus(message, detail)
		dialog.spinner.classList.add('d-none')
		dialog.footer.classList.remove('d-none')
		dialog.done.focus()
	}

	function rollbackStage({ stage } = {}) {
		if ( !running ) { return }
		const messages = {
			backup  : 'Backing up the current ZIP…',
			install : 'Installing the Vault ZIP…',
			refresh : 'Refreshing the collection…',
			restore : 'Restoring the backup ZIP…',
			verify  : 'Checking the backup ZIP…',
			verifyUpdate : 'Checking the Vault ZIP…',
		}
		if ( Object.hasOwn(messages, stage) ) { setStatus(messages[stage]) }
	}

	async function runRollback(restore, kind = 'rollback') {
		const isUpdate = kind === 'update'
		const title = isUpdate ? 'Install Vault update' : 'Restore mod backup'
		const status = isUpdate ? 'Checking the Vault ZIP…' : 'Checking the backup ZIP…'
		if ( !start(title, status) ) { return null }
		let result
		try {
			result = await restore()
		} catch (err) {
			result = { error : err.message, ok : false }
		}
		if ( !result?.ok ) {
			const error = result?.error ?? (isUpdate ? 'The Vault update could not be installed.' : 'The backup could not be restored.')
			finish(isUpdate ? 'Vault update failed' : 'Rollback failed', error)
			return { error, ok : false }
		}
		const message = isUpdate ? `Version ${result.version} was installed from the Vault.` :
			(result.version ? `Version ${result.version} was restored.` : 'The backup ZIP was restored.')
		finish(isUpdate ? 'Vault update complete' : 'Rollback complete', message, result.refreshWarning)
		if ( !result.refreshWarning ) { window.taskCompletion.play(result) }
		return result
	}

	return { finish, rollbackStage, runRollback, setStatus, start }
})()
