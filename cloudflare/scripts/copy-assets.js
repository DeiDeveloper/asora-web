import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const cloudflareDirectory = resolve(scriptDirectory, '..');
const projectDirectory = resolve(cloudflareDirectory, '..');
const publicDirectory = resolve(cloudflareDirectory, 'public');

mkdirSync(publicDirectory, { recursive: true });
rmSync(resolve(publicDirectory, 'admin.html'), { force: true });

const files = [
    [resolve(projectDirectory, 'asora_paraguay_conservaci_n_y_monitoreo_de_aves.html'), 'index.html'],
    [resolve(projectDirectory, 'asora_paraguay_conservaci_n_y_monitoreo_de_aves.html'), 'asora_paraguay_conservaci_n_y_monitoreo_de_aves.html'],
    [resolve(projectDirectory, 'asora-admin', 'admin.html'), 'admin/index.html'],
    [resolve(projectDirectory, 'asora-logo.png'), 'asora-logo.png']
];

const imagesSourceDir = resolve(projectDirectory, 'images');
if (existsSync(imagesSourceDir)) {
    for (const entry of readdirSync(imagesSourceDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.(png|jpe?g|webp|svg)$/i.test(entry.name)) {
            files.push([join(imagesSourceDir, entry.name), join('images', entry.name)]);
        }
    }
}

for (const [source, destination] of files) {
    const target = resolve(publicDirectory, destination);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
}

console.log(`Copied ${files.length} ASORA assets into cloudflare/public.`);
