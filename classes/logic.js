import express from 'express';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import storage from './storage.js';
import logs from './logs.js';
import api from './api.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const publicFolder = path.resolve(appRoot, process.env.PUBLIC_FOLDER || 'public');

export function sourceFileUrl(domain, folder, filename) {
	if (typeof domain !== 'string' || domain.trim() === '') throw new Error('Missing source node domain');
	const protocol = /^(localhost|127\.0\.0\.1)(:|$)/.test(domain) ? 'http' : 'https';
	const url = new URL(domain.includes('://') ? domain : `${protocol}://${domain}`);
	if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
		throw new Error('Invalid source node URL');
	}
	url.pathname = `/${encodeURIComponent(folder)}/${encodeURIComponent(filename)}`;
	url.search = '';
	url.hash = '';
	return url.href;
}

class Logic {
	taskList = {};

	resolvePublicPath(...segments) {
		const resolved = path.resolve(publicFolder, ...segments);
		const relative = path.relative(publicFolder, resolved);

		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			throw new Error('Refusing path outside the public folder');
		}

		return resolved;
	}

	async moveFile(fileFolder, hostdomain, targetFile, uid) {
		const fullPath = this.resolvePublicPath(fileFolder);
		if (!fs.existsSync(fullPath)) {
			logs.log(`Creating folder ${fullPath}`);
			fs.mkdirSync(fullPath, { recursive: true });
		}

		if (!fs.existsSync(targetFile)) {
			try {
				const url = sourceFileUrl(hostdomain, fileFolder, path.basename(targetFile));
				const fileResponse = await axios.get(url, { responseType: 'arraybuffer' });

				fs.writeFileSync(targetFile, fileResponse.data);
				logs.log(`[${uid}] Processed file ${targetFile}`);
				this.taskList[uid] = true;
			} catch (error) {
				logs.log(`[${uid}] Could not fetch file. HTTP Error: ${error.response?.status || error.message}`, true);
			}
		} else {
			logs.log(`[${uid}] Target file already exists. Skipping...`, true);
		}
	}

	async delete(targetFile, uid) {
		if (fs.existsSync(targetFile)) {
			fs.unlinkSync(targetFile);
			logs.log(`[${uid}] Deleted file ${targetFile}`, true);
			this.taskList[uid] = true;
		} else {
			logs.log(`[${uid}] File to delete does not exist. Skipping...`, true);
		}
	}

	async loop(auth, secret, version) {
		let freeSpace = 0;
		let currentUsage = 0;

		try {
			freeSpace = await storage.freeSpace();
		} catch (error) {
			logs.log('Error fetching free space:', true);
			logs.log(error.message, true);
		}

		try {
			currentUsage = await storage.folderSize(publicFolder);
		} catch (error) {
			logs.log('Error calculating folder size:', true);
			logs.log(error.message, true);
		}

		// Preparing postdata
		const postData = {
			auth: auth,
			secret: secret,
			free: freeSpace,
			used: currentUsage,
			version: version
		};

		try {
			var data = []
			await api.call('nodes/verify', postData)
				.then(response => {
					data = response;
				})
				.catch(error => console.error('Error authenticating:', error));


			// No data or wrong data received
			if (!data) {
				logs.log('Printscreen selfhosted node failed, unknown data received from main node!', true);
				return;
			}

			// API didn't accept credentials
			if (!data.success) {
				logs.log('Authentication with Printscreen main node failed!', true);
				logs.log(data, true);
				return;
			}

			// Fetching stats
			const { url, ownerUid, ownerUsername, lastOperation, nodename, allocation, active } = data;

			logs.log(`Authenticated node as ${nodename} (${url}) owned by ${ownerUsername} (${ownerUid})`);
			logs.log(`Last operation occurred at ${lastOperation} (${Math.round((Date.now() / 1000) - lastOperation)} seconds ago)`);

			if(active === 0) {
				logs.log('Node is marked as inactive. Skipping operations...', true);
				logs.transmitLogs(auth, secret, this.taskList);
				return;
			}

			// Process actions
			const actions = data.actions;
			logs.log(`Found ${actions.length} task(s) to work on...`);

			await Promise.all(actions.map(async (row) => {
				const { uid, folder, filename, extension, hostdomain } = row.data;
				const targetFile = this.resolvePublicPath(folder, `${filename}.${extension}`);

				switch (row.type) {
					case 'move':
						await this.moveFile(folder, hostdomain, targetFile, uid);
						break;

					case 'delete':
						await this.delete(targetFile, uid);
						break;

					default:
						break;
				}
			}));

			await logs.transmitLogs(auth, secret, this.taskList);
			this.taskList = {};
		} catch (error) {
			logs.log(error);
			logs.log('Error communicating with Printscreen main node:', true);
			if (!error.response?.data?.error) return;
			logs.log(error.response.data.error, true);
		}
	}

	setup(app) {
		app.use(express.static(path.join(__dirname, "../", 'public')));

		app.get("/health", (_, res) => {
			logs.log("Health check received. Responding OK.");
			res.status(200).send("OK");
		});

		// Fallback route to handle dynamic paths manually
		app.get('/*', (req, res) => {
			const filePath = path.join(__dirname, 'public', req.path);

			res.sendFile(filePath, (err) => {
				if (err) {
					res.status(404).json({
						error: 'File not found',
						path: req.path,
						status: 404,
					});
				}
			});
		});

/*
		if (!fs.existsSync(publicFolder)) {
			logs.log('Folder public missing. Creating...');
			fs.mkdirSync(publicFolder);
		}
*/
	}
}

export default new Logic();
