import { sleep, StreamSplitter, SerialExecutor } from "@alexgyver/utils";

export default class SerialJS {
    // MARK: handlers
    onbin = null;
    ontext = null;

    onopen() { }
    onclose() { }
    onchange(s) { }
    onselect(name) { }
    onerror(e) { }

    // MARK: constructor
    constructor(params = {}) {
        const def = {
            eol: /\r?\n/,
            baud: 115200,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            bufferSize: 255,
            flowControl: 'none',
            auto_open: false,
            reconnect: 1000,
            forgetOtherPorts: true,
        };
        this.cfg = { ...def, ...params };

        this.restore().then(() => this.onselect(this.getName())).catch(e => this._error(e));
        this.splitter = new StreamSplitter(this.cfg.eol);
        this.splitter.ontext = (t) => {
            try {
                this.ontext?.(t);
            } catch (e) {
                this._error(e);
            }
        };
    }

    // MARK: methods
    config(params = {}) {
        this.cfg = { ...this.cfg, ...params };
        this.splitter.eol = this.cfg.eol;
    }

    static supported() {
        return 'serial' in navigator;
    }

    opened() {
        return this._state == 'open';
    }

    selected() {
        return !!this._port;
    }

    getInfo() {
        return this._port?.getInfo() ?? null;
    }

    getName() {
        if (!this._port) return 'None';

        const info = this.getInfo();

        if (info.bluetoothServiceClassId !== undefined) {
            return 'Bluetooth SPP';
        }

        switch (info.usbVendorId) {
            case 0x1a86: // WCH
                switch (info.usbProductId) {
                    case 0x55d2: return 'CH342';
                    case 0x55d3: return 'CH343';
                    case 0x55d4: return 'CH9102';
                    case 0x55d5: return 'CH344';
                    case 0x55d7: return 'CH9103';
                    case 0x55da: case 0x55db: case 0x55dd: case 0x55de: return 'CH347';
                    case 0x7584: return 'CH340S';
                    case 0x7522: case 0x7523: return 'CH340';
                    case 0x5512: case 0x5523: case 0x5584: return 'CH341';
                }
                break;

            case 0x0403: // FTDI
                switch (info.usbProductId) {
                    case 0x6001: case 0x6006: case 0xfbfa: return 'FT232';
                    case 0x6010: return 'FT2232';
                    case 0x6011: return 'FT4232H';
                    case 0x6014: return 'FT232H';
                    case 0x6015: return 'FT230X/FT231X';
                    case 0x6040: case 0x6042: return 'FT2232HP';
                    case 0x6041: case 0x6043: return 'FT4232HP';
                    case 0x6044: return 'FT233HP';
                    case 0x6045: return 'FT232HP';
                }
                break;

            case 0x10c4: // Silicon Labs
                switch (info.usbProductId) {
                    case 0xea60: case 0xea61: case 0xea63: return 'CP210x';
                    case 0xea70: return 'CP2105';
                    case 0xea71: return 'CP2108';
                }
                break;

            case 0x067b: // Prolific
                switch (info.usbProductId) {
                    case 0x2303: case 0x2304:
                    case 0x23a3: case 0x23b3: case 0x23c3:
                    case 0x23d3: case 0x23e3: case 0x23f3:
                        return 'PL2303';
                }
                break;
        }

        return 'Unknown';
    }

    async select() {
        try {
            // picker вызывается до закрытия, отмена сохраняет прежнее соединение
            const port = await navigator.serial.requestPort();
            if (port === this._port) return true;
            await this.close();

            this._port = port;

            if (this.cfg.forgetOtherPorts) {
                try {
                    const ports = await navigator.serial.getPorts();
                    for (const p of ports) {
                        if (p !== port) await p.forget();
                    }
                } catch (e) {
                    this._error(e);
                }
            }

        } catch (e) {
            if (e.name !== 'NotFoundError') this._error(e);
            return false;
        }
        this.onselect(this.getName());
        if (this.cfg.auto_open) await this.open();
        return true;
    }

    async getPorts() {
        return navigator.serial.getPorts();
    }

    async restore() {
        const previous = this._port;
        const ports = await this.getPorts();

        // незавершённое восстановление не должно перезаписать ручной выбор
        if (this._port !== previous) return this.selected();
        if (ports.includes(this._port)) return true;

        this._port = this.cfg.forgetOtherPorts
            ? (ports[0] ?? null)
            : (ports.length === 1 ? ports[0] : null);

        return this.selected();
    }

    async forget() {
        await this.close();
        if (!this._port) return false;

        const port = this._port;
        this._port = null;

        try {
            await port.forget();
            this.onselect(this.getName());
            return true;
        } catch (e) {
            this._port = port;
            this._error(e);
            return false;
        }
    }

    async open() {
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }

        if (this.opened()) return true;
        if (this._openPromise) return this._openPromise;
        if (this._state !== 'closed') return false;

        if (this.cfg.reconnect) this.retry = true;

        const promise = this._connect();
        this._openPromise = promise;
        try {
            return await promise;
        } finally {
            if (this._openPromise === promise) this._openPromise = null;
        }
    }
    async _connect() {
        this._change('opening');

        try {
            if (!this._port) await this.restore();

            if (!this._port) {
                throw new Error('No port');
            }

            if (this._state === 'closing') {
                await this._cleanup();
                return false;
            }

            await this._port.open(this._openOptions());

            if (this._state === 'closing') {
                await this._cleanup();
                return false;
            }

            this.writer = this._port.writable.getWriter();
            this.reader = this._port.readable.getReader();

            this._sender.reset();
            this._change('open');
            void this._listen();
            return true;
        } catch (e) {
            this._error(e);
        }

        await this._cleanup();
        return false;
    }

    async _listen() {
        try {
            while (this._state === 'open') {
                const { value, done } = await this.reader.read();

                if (done) break;

                if (value) {
                    try {
                        this.onbin?.(value);
                    } catch (e) {
                        this._error(e);
                    }

                    if (this.ontext) {
                        this.splitter.write(
                            this._decoder.decode(value, { stream: true })
                        );
                    }
                }
            }
        } catch (e) {
            this._error(e);
        }

        await this._cleanup();
    }

    async _cleanup() {
        this._sender.reset();

        try {
            if (this.reader) this.reader.releaseLock();
        } catch (e) { }

        try {
            if (this.writer) this.writer.releaseLock();
        } catch (e) { }

        this.reader = null;
        this.writer = null;

        try {
            if (this._port) await this._port.close();
        } catch (e) { }

        this._change('closed');

        if (this.retry && this.cfg.reconnect && !this._retryTimer) {
            this._retryTimer = setTimeout(() => {
                this._retryTimer = null;
                if (this.retry) void this.open();
            }, this.cfg.reconnect);
        }
    }

    async close() {
        this.retry = false;
        clearTimeout(this._retryTimer);
        this._retryTimer = null;

        this._sender.reset();
        await this._close();
        return true;
    }
    async _close() {
        switch (this._state) {
            case 'closed':
                return;

            case 'opening':
                this._change('closing');
                break;

            case 'open':
                this._change('closing');

                if (this.reader) {
                    try {
                        await this.reader.cancel();
                    } catch (e) { }
                }

                break;
        }

        let i = 0;
        while (this._state === 'closing') {
            await sleep(10);

            if (++i > 200) {
                this._error('Close timeout');
                this._change('closed');
                break;
            }
        }
    }

    async sendText(text) {
        return this.sendBin(new TextEncoder().encode(text));
    }

    async sendBin(data) {
        if (!this.opened() || !this.writer) return false;

        try {
            return await this._sender.run(async () => {
                if (!this.opened() || !this.writer) return false;
                await this.writer.write(data);
                return true;
            });
        } catch (e) {
            if (this.opened()) this._error(e);
            return false;
        }
    }

    // MARK: private
    _port = null;
    _decoder = new TextDecoder();
    _sender = new SerialExecutor();
    _state = 'closed';
    _retryTimer = null;
    _openPromise = null;

    _openOptions() {
        return {
            baudRate: this.cfg.baud,
            dataBits: this.cfg.dataBits,
            stopBits: this.cfg.stopBits,
            parity: this.cfg.parity,
            bufferSize: this.cfg.bufferSize,
            flowControl: this.cfg.flowControl,
        };
    }

    _error(e) {
        this.onerror(e instanceof Error ? e : new Error(String(e)));
    }
    _change(s) {
        if (this._state === s) return;

        this._state = s;
        this.onchange(s);

        switch (s) {
            case 'open': this.onopen(); break;
            case 'closed': this.onclose(); break;
        }
    }
}
