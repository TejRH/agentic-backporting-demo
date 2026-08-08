'use strict';

const fs = require('fs');
const path = require('path');
const tar = require('tar-stream');

// archive-utils
// Extracts every member of a tar archive into a destination directory.

function extract(archivePath, destDir) {
    return new Promise((resolve, reject) => {
        const extractStream = tar.extract();
        const written = [];

        extractStream.on('entry', (header, stream, next) => {
            stream.on('error', () => {});
            const buffers = [];
            stream.on('data', (buffer) => buffers.push(buffer));
            stream.on('end', () => {
                const target = path.join(destDir, header.name);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, Buffer.concat(buffers));
                written.push(target);
                next();
            });
            stream.resume();
        });

        extractStream.on('finish', () => resolve(written));
        extractStream.on('error', reject);

        const source = fs.createReadStream(archivePath);
        source.on('error', reject);
        source.pipe(extractStream);
    });
}

function describe() {
    return 'archive-utils v3.13 (pinned)';
}

module.exports = { extract, describe };
