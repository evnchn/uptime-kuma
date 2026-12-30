import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { io } from "socket.io-client";
import { GenericContainer, Wait } from "testcontainers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, "../../data/test-socket-early-events");
const username = "admin";
const password = "Kuma-Test-8f4Q2xR9p";

/**
 * Get a free TCP port from the OS.
 * @returns A free port
 */
function getFreePort() {
    return new Promise<number>((resolve, reject) => {
        const server = net.createServer();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as net.AddressInfo;
            server.close(() => resolve(port));
        });
    });
}

/**
 * Connect and send an event right away, like a client which was used while it was reconnecting.
 * @param baseUrl URL of the server
 * @param cookie Session cookie
 * @returns "ok", an error message, or "no reply"
 */
function sendOnConnect(baseUrl: string, cookie: string) {
    return new Promise<string>((resolve) => {
        const socket = io(baseUrl, {
            extraHeaders: { cookie },
            transports: ["websocket"],
            reconnection: false,
            forceNew: true,
        });
        const done = (result: string) => {
            clearTimeout(timeout);
            socket.close();
            resolve(result);
        };
        const timeout = setTimeout(() => done("no reply"), 3000);
        socket.on("connect_error", (e) => done(e.message));
        socket.emit("getSettings", (res) => done(res.ok ? "ok" : res.msg));
    });
}

// On MariaDB, unlike SQLite, the session lookup takes long enough for events to arrive in the meantime
test(
    "Events sent right after connecting are answered (#7710)",
    {
        skip:
            (!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64")) ||
            !!process.env.SKIP_TESTCONTAINER,
        timeout: 300000,
    },
    async () => {
        const mariadb = await new GenericContainer("mariadb:12")
            .withEnvironment({
                MARIADB_ROOT_PASSWORD: "root",
                MARIADB_ROOT_HOST: "%",
                MARIADB_DATABASE: "kuma",
            })
            .withExposedPorts(3306)
            .withWaitStrategy(Wait.forLogMessage("ready for connections", 2))
            .withStartupTimeout(120000)
            .start();

        fs.rmSync(dataDir, { recursive: true, force: true });
        const port = await getFreePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const child = spawn(process.execPath, ["--import=tsx", "server/server.js"], {
            cwd: path.join(__dirname, "../.."),
            env: {
                ...process.env,
                DATA_DIR: dataDir,
                UPTIME_KUMA_PORT: String(port),
                UPTIME_KUMA_DB_TYPE: "mariadb",
                UPTIME_KUMA_DB_HOSTNAME: mariadb.getHost(),
                UPTIME_KUMA_DB_PORT: String(mariadb.getMappedPort(3306)),
                UPTIME_KUMA_DB_NAME: "kuma",
                UPTIME_KUMA_DB_USERNAME: "root",
                UPTIME_KUMA_DB_PASSWORD: "root",
                UK_INITIAL_ADMIN_USERNAME: username,
                UK_INITIAL_ADMIN_PASSWORD: password,
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => (output += data));

        try {
            let login: Response | undefined;
            for (let i = 0; i < 240 && login?.status !== 200; i++) {
                await new Promise((resolve) => setTimeout(resolve, 500));
                login = await fetch(`${baseUrl}/api/auth/sign-in/username`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ username, password }),
                }).catch(() => undefined);
            }
            assert.strictEqual(login?.status, 200, `login failed\n${output}`);
            const cookie = login.headers
                .getSetCookie()
                .map((value) => value.split(";")[0])
                .join("; ");

            const results: string[] = [];
            for (let i = 0; i < 40; i++) {
                results.push(await sendOnConnect(baseUrl, cookie));
            }
            const failed = results.filter((result) => result !== "ok");
            assert.deepStrictEqual(failed, [], `${failed.length} of ${results.length} events failed`);
        } finally {
            child.kill();
            await mariadb.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
);
