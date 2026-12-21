import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const prompt = createInterface({ input: stdin, output: stdout });
try {
    const password = await prompt.question('Nueva contraseña administrativa (mínimo 16 caracteres): ');
    if (password.length < 16) {
        throw new Error('La contraseña debe tener al menos 16 caracteres.');
    }
    const iterations = 100000;
    const salt = randomBytes(16);
    const digest = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    console.log(`\n${['pbkdf2-sha256', iterations, salt.toString('base64url'), digest.toString('base64url')].join(':')}`);
} finally {
    prompt.close();
}
