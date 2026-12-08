const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { setTimeout : delay } = require('node:timers/promises')
const StreamZip = require('node-stream-zip')
const { XMLParser } = require('fast-xml-parser')
const { readRemoteModDesc } = require('./remoteZipModDesc.js')

const pageLimit = 2 * 1024 * 1024
const archiveLimit = 32 * 1024 * 1024
const fileRequestInterval = 650
const xmlParser = new XMLParser({ parseTagValue : false, processEntities : false })
let nextFileRequest = 0

class ItchRateLimitError extends Error {
	constructor(header) {
		super('itch.io temporarily limited download requests. Try the update check again later.')
		this.retryAfter = header
	}
}

function failure(error) {
	return { error, ok : false, source : 'itch' }
}

function itchProjectURL(source) {
	if ( typeof source !== 'string' || !URL.canParse(source) ) { return null }
	const url = new URL(source)
	if ( url.protocol !== 'https:' || url.username || url.password || url.port ||
		! /^[a-z0-9-]+\.itch\.io$/u.test(url.hostname) || ! /^\/[a-z\d_-]+\/?$/iu.test(url.pathname) ) {
		return null
	}
	return `${url.origin}${url.pathname.replace(/\/$/u, '')}`
}

function itchUploadCards(html) {
	const uploadPattern = /<div\s+class="upload">\s*(?:<a\b[^>]*\bdata-upload_id="(\d+)"[^>]*>[^<]*<\/a>\s*)?<div\s+class="info_column">\s*<div\s+class="upload_name">\s*<strong\b[^>]*\bclass="name"[^>]*>([^<]+)<\/strong>([\s\S]*?)<\/div>/giu
	return [...html.matchAll(uploadPattern)]
		.map(([, id, name, details]) => ({
			external : /<div\b[^>]*\bclass="external_label"/iu.test(details),
			id,
			name : name.trim(),
			size : /<span\s+class="file_size">\s*<span>([^<]+)<\/span>/iu.exec(details)?.[1].trim() ?? null,
		}))
}

function matchingUpload(html, modName) {
	const expectedName = modName.toLowerCase()
	const matches = itchUploadCards(html)
		.filter(({ external, id, name }) => {
			// itch.io labels can include a creator-written version suffix and omit the file extension.
			const label = /^([a-z\d_-]+)(\.zip)?(\s+v(?:ersion\s+)?\d{1,8}(?:\.\d{1,8}){1,3}(?:\.zip)?)?$/iu.exec(name)
			return !external && id !== undefined && label?.[1].toLowerCase() === expectedName && (label[2] !== undefined || label[3] !== undefined)
		})
	return matches.length === 1 ? matches[0] : null
}

async function* limitedChunks(stream, limit) {
	let size = 0
	for await ( const chunk of stream ) {
		size += chunk.length
		if ( size > limit ) { throw new RangeError('Response exceeds the check size limit') }
		yield chunk
	}
}

async function* limitedBody(response, limit) {
	if ( response.status === 429 ) {
		await response.body?.cancel()
		throw new ItchRateLimitError(response.headers.get('retry-after'))
	}
	if ( Number(response.headers.get('content-length')) > limit ) {
		await response.body?.cancel()
		throw new RangeError('Response exceeds the check size limit')
	}
	if ( !response.ok || response.body === null ) {
		await response.body?.cancel()
		throw new Error('Unsupported response')
	}
	yield* limitedChunks(response.body, limit)
}

async function readText(stream) {
	const chunks = []
	for await ( const chunk of stream ) { chunks.push(chunk) }
	return Buffer.concat(chunks).toString('utf8')
}

function saveCookies(response, cookies) {
	for ( const header of response.headers.getSetCookie() ) {
		const cookie = header.split(';', 1)[0]
		const separator = cookie.indexOf('=')
		if ( separator > 0 ) { cookies.set(cookie.slice(0, separator), cookie) }
	}
}

async function readPage(url, request, cookies) {
	const headers = { Cookie : [...cookies.values()].join('; ') }
	return request(url, { headers, redirect : 'error' }, async (response) => {
		saveCookies(response, cookies)
		return { html : await readText(limitedBody(response, pageLimit)), url }
	})
}

async function postDownload(url, page, request, cookies) {
	const csrfToken = /<meta\s+name="csrf_token"\s+value="([^"]+)"/iu.exec(page.html)?.[1]
	if ( !csrfToken ) { return null }
	return request(url, {
		body     : new URLSearchParams({ csrf_token : csrfToken }),
		headers  : { Cookie : [...cookies.values()].join('; '), Referer : page.url, 'X-Requested-With' : 'XMLHttpRequest' },
		method   : 'POST',
		redirect : 'error',
	}, async (response) => {
		saveCookies(response, cookies)
		return JSON.parse(await readText(limitedBody(response, 64 * 1024)))
	})
}

async function postFileDownload(url, page, request, cookies, signal) {
	const post = async () => {
		signal.throwIfAborted()
		const now = performance.now()
		const start = Math.max(now, nextFileRequest)
		nextFileRequest = start + fileRequestInterval
		if ( start > now ) { await delay(start - now, undefined, { signal }) }
		return postDownload(url, page, request, cookies)
	}
	try {
		return await post()
	} catch (err) {
		if ( !(err instanceof ItchRateLimitError) ) { throw err }
		const retryHeader = err.retryAfter?.trim()
		const retryMS = retryHeader === undefined ? 2000 : /^\d+$/u.test(retryHeader) ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now()
		if ( !Number.isFinite(retryMS) || retryMS > 5000 ) { throw err }
		await delay(Math.max(1000, retryMS), undefined, { signal })
		return post()
	}
}

async function readFreeDownloadPage(project, request, cookies) {
	const purchaseURL = `${project.url}/purchase`
	if ( !project.html.includes(`href="${purchaseURL}"`) ) { return null }
	const purchase = await readPage(purchaseURL, request, cookies)
	const freeButton = /<a\b[^>]*\bclass="[^"]*\bdirect_download_btn\b[^"]*"[^>]*>/iu
	if ( !freeButton.test(purchase.html) ) { return null }

	// Follow the site's "No thanks" action using only this anonymous session.
	const result = await postDownload(`${project.url}/download_url`, purchase, request, cookies)
	if ( typeof result?.url !== 'string' || !URL.canParse(result.url, project.url) ) { return null }
	const url = new URL(result.url, project.url)
	const projectURL = new URL(project.url)
	const downloadPath = `${projectURL.pathname}/download`
	if ( url.origin !== projectURL.origin || url.username || url.password ||
		!(url.pathname === downloadPath || url.pathname.startsWith(`${downloadPath}/`)) ) { return null }
	return readPage(url.href, request, cookies)
}

function itchDownloadURL(value) {
	if ( typeof value !== 'string' || !URL.canParse(value) ) { return null }
	const url = new URL(value)
	if ( url.protocol !== 'https:' || url.username || url.password || url.port ) { return null }
	const host = url.hostname
	const itchCDN = host.endsWith('.itch.zone')
	const itchMirror = host === 'itchio-mirror.cb031a832f44726753d6267436f3b414.r2.cloudflarestorage.com'
	return itchCDN || itchMirror ? url : null
}

function dispositionFileName(response) {
	const disposition = response.headers.get('content-disposition') ?? ''
	const match = /(?:^|;)\s*filename=(?:"([^"]+)"|([^;\s]+))/iu.exec(disposition)
	return match?.[1] ?? match?.[2]
}

function discoveryZIPCards(cards) {
	return cards.filter(({ external }) => !external).map((upload) => ({
		...upload,
		label : upload.name.replace(/(\.zip)\s+\(v?\d+(?:\.\d+){1,3}\)$/iu, '$1'),
	})).filter(({ label }) =>
		/\.zip(?:$|\s+v(?:ersion\s+)?\d)/iu.test(label) || /^FS25_[a-z\d_]+(?:\s+v(?:ersion\s+)?[\d.]+)?$/iu.test(label))
}

async function readDiscoveryFileInfo(projectURL, request) {
	const page = await readPage(projectURL, request, new Map())
	const cards = itchUploadCards(page.html)
	const uploads = discoveryZIPCards(cards)
	const unique = new Map(uploads.map((upload) => [upload.id ?? upload.name, upload.size]))
	const externalFiles = cards.filter(({ external }) => external)
	return {
		externalFiles : externalFiles.map(({ name }) => URL.canParse(name) ? new URL(name).hostname : name.slice(0, 240)),
		externalOnly : externalFiles.length !== 0 && uploads.length === 0,
		sizes : [...unique.values()].map((size) => size?.slice(0, 24) ?? null),
	}
}

function discoveryZIPUploads(cards) {
	const uploads = cards.filter(({ id }) => id !== undefined)
	return [...new Map(uploads.map((upload) => [upload.id, upload])).values()].map(({ id, label, name, size }) => {
		const match = /^([a-z][a-z\d_]{0,199})(?:\.zip)?(?:\s+v(?:ersion\s+)?[\d.]+(?:\.zip)?)?$/iu.exec(label)
		return { fileName : match ? `${match[1]}.zip` : null, id, name : name.slice(0, 240), size : size?.slice(0, 24) ?? null }
	})
}

async function prepareDiscoveryItchZIPs(source, fetchRemote, signal) {
	const projectURL = itchProjectURL(source)
	if ( projectURL === null ) { throw new Error('This is not a supported itch.io project link.') }
	const request = (url, options, consume) => fetchRemote(url, { ...options, signal }, consume)
	const cookies = new Map()
	const project = await readPage(projectURL, request, cookies)
	const cards = itchUploadCards(project.html)
	const hostedZIPs = discoveryZIPCards(cards)
	if ( hostedZIPs.length === 0 && cards.some(({ external }) => external) ) {
		throw new Error('This listing uses an external host. Open it on itch.io to find the download.')
	}
	const directUploads = discoveryZIPUploads(hostedZIPs)
	const page = directUploads.length === 0 ? await readFreeDownloadPage(project, request, cookies) : project
	const uploads = page === null || page === project ? directUploads : discoveryZIPUploads(discoveryZIPCards(itchUploadCards(page.html)))
	if ( uploads.length === 0 ) { throw new Error('No supported public ZIP was found. Open the project on itch.io to download it.') }

	return {
		uploads,
		async getDownloadURL(upload) {
			const download = await postFileDownload(`${projectURL}/file/${upload.id}`, page, request, cookies, signal)
			const downloadURL = download?.external === true ? null : itchDownloadURL(download?.url)
			if ( downloadURL === null ) { throw new Error('itch.io did not provide a supported public ZIP download. Open the project on itch.io.') }
			return downloadURL
		},
	}
}

// User-initiated downloads have a transfer timeout and a no-data timeout.
async function streamDiscoveryItchZIP(url, upload, folder, { fetchZIP = fetch, onProgress = () => {}, signal } = {}) {
	const controller = new AbortController()
	const transferSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(60 * 60 * 1000), ...(signal ? [signal] : [])])
	let idleTimer
	const resetIdleTimeout = () => {
		clearTimeout(idleTimer)
		idleTimer = setTimeout(() => controller.abort(new Error('The itch.io download stalled. Try again.')), 120000)
		idleTimer.unref?.()
	}
	try {
		resetIdleTimeout()
		const response = await fetchZIP(url, { headers : { 'Accept-Encoding' : 'identity' }, redirect : 'error', signal : transferSignal })
		if ( response.status !== 200 || response.body === null ) {
			await response.body?.cancel()
			throw new Error(`The itch.io ZIP download returned HTTP ${response.status}.`)
		}
		const fileName = dispositionFileName(response) ?? upload.fileName ?? upload.name
		if ( !/^[a-z][a-z\d_]{0,199}\.zip$/iu.test(fileName) ) {
			await response.body.cancel()
			throw new Error('The download did not provide a usable mod ZIP filename. Open the project on itch.io.')
		}
		const contentLength = Number(response.headers.get('content-length'))
		const encoding = response.headers.get('content-encoding')
		const total = (encoding === null || encoding === 'identity') && contentLength > 0 && Number.isSafeInteger(contentLength) ? contentLength : null
		let downloaded = 0
		let lastReport = performance.now()
		const meter = new Transform({ transform(chunk, _encoding, callback) {
			downloaded += chunk.length
			resetIdleTimeout()
			if ( performance.now() - lastReport >= 250 ) {
				lastReport = performance.now()
				onProgress(downloaded, total)
			}
			callback(null, chunk)
		} })
		const filePath = path.join(folder, fileName)
		onProgress(0, total)
		await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(filePath, { flags : 'wx' }), { signal : transferSignal })
		if ( total !== null && downloaded !== total ) { throw new Error('The itch.io ZIP download was incomplete.') }
		onProgress(downloaded, total)
		return filePath
	} catch (err) {
		if ( transferSignal.aborted && transferSignal.reason instanceof Error ) { throw transferSignal.reason }
		throw err
	} finally {
		clearTimeout(idleTimer)
	}
}

async function readModVersion(file) {
	const zip = new StreamZip.async({ file })
	try {
		const entries = Object.values(await zip.entries()).filter((entry) => entry.name.toLowerCase() === 'moddesc.xml')
		if ( entries.length !== 1 || entries[0].isDirectory || entries[0].size > pageLimit ) { return null }
		const xml = await readText(limitedChunks(await zip.stream(entries[0].name), pageLimit))
		return parseModVersion(xml)
	} finally {
		await zip.close()
	}
}

function parseModVersion(xml) {
	const version = xmlParser.parse(xml, true).modDesc?.version
	return typeof version === 'string' && /^\d{1,8}(?:\.\d{1,8}){0,3}$/u.test(version) ? version : null
}

async function checkLargeZIP(expectedName, downloadURL, request, etag) {
	try {
		const xml = await readRemoteModDesc(request, downloadURL, { etag, xmlLimit : pageLimit })
		const version = xml === null ? null : parseModVersion(xml)
		if ( version === null ) { return failure('The matching large ZIP does not have a comparable mod version.') }
		return {
			assetName : expectedName,
			downloadURL : null,
			hasDownload : false,
			manualDownloadReason : 'Version verified from modDesc.xml. Open itch.io to download this large ZIP.',
			ok : true,
			source : 'itch',
			version,
		}
	} catch (err) {
		return failure(`Could not verify the large itch.io ZIP with a partial download. ${err.message}`)
	}
}

// eslint-disable-next-line complexity
async function checkItchUpdate(source, modName, fetchRemote, install = null) {
	const projectURL = itchProjectURL(source)
	if ( projectURL === null || typeof modName !== 'string' || ! /^[a-z\d_-]{1,200}$/iu.test(modName) ) {
		return failure('The saved link or mod name is outside the supported itch.io download format.')
	}
	try {
		const signal = AbortSignal.timeout(35000)
		const request = (url, options, consume) => fetchRemote(url, { ...options, signal }, consume)
		const cookies = new Map()
		const project = await readPage(projectURL, request, cookies)
		const directUpload = matchingUpload(project.html, modName)
		const page = directUpload === null ? await readFreeDownloadPage(project, request, cookies) : project
		const upload = directUpload ?? (page === null ? null : matchingUpload(page.html, modName))
		if ( upload === null ) { return failure('Could not match a single itch.io ZIP to the local mod filename.') }
		const download = await postFileDownload(`${projectURL}/file/${upload.id}`, page, request, cookies, signal)
		const downloadURL = download?.external === true ? null : itchDownloadURL(download?.url)
		if ( downloadURL === null ) { return failure('itch.io did not provide a supported public ZIP download.') }

		const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fsgma-itch-'))
		try {
			const file = path.join(folder, 'check.zip')
			const expectedName = `${modName}.zip`
			let archiveETag = null
			const downloaded = await request(downloadURL, { headers : { 'Accept-Encoding' : 'identity' }, redirect : 'error' }, async (response) => {
				const actualName = dispositionFileName(response)
				const exactLabel = upload.name.toLowerCase() === expectedName.toLowerCase()
				if ( (actualName === undefined && !exactLabel) ||
					(actualName !== undefined && actualName.toLowerCase() !== expectedName.toLowerCase()) ) {
					await response.body?.cancel()
					return false
				}
				archiveETag = response.headers.get('etag')
				await pipeline(limitedBody(response, archiveLimit), fs.createWriteStream(file, { flags : 'wx' }))
				return true
			}).catch((err) => {
				if ( err instanceof RangeError ) { return 'tooLarge' }
				throw err
			})
			if ( downloaded === 'tooLarge' ) {
				return install === null ? checkLargeZIP(expectedName, downloadURL, request, archiveETag) :
					failure('The itch.io ZIP exceeds the 32 MiB limit for automatic downloads.')
			}
			if ( !downloaded ) { return failure('The itch.io download filename does not match the local mod.') }
			const version = await readModVersion(file)
			if ( version === null ) { return failure('The matching ZIP does not have a comparable mod version.') }
			if ( install !== null ) {
				if ( version !== install.expectedVersion ) {
					return failure(`The itch.io ZIP contains version ${version}, but version ${install.expectedVersion} was expected. Refresh update checks.`)
				}
				await fs.promises.copyFile(file, install.filePath, fs.constants.COPYFILE_EXCL)
			}
			return { assetName : expectedName, downloadURL : null, hasDownload : false, ok : true, source : 'itch', version }
		} finally {
			await fs.promises.rm(folder, { force : true, recursive : true })
		}
	} catch (err) {
		return failure(err instanceof ItchRateLimitError ? err.message : 'Could not verify the public ZIP from itch.io. Try the update check again or open the mod page.')
	}
}

module.exports = { checkItchUpdate, itchProjectURL, prepareDiscoveryItchZIPs, readDiscoveryFileInfo, streamDiscoveryItchZIP }
