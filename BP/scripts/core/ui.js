import { system } from '@minecraft/server';
import {
  CustomForm,
  DataDrivenScreenClosedReason,
  ObservableBoolean,
  ObservableNumber,
  ObservableString,
} from '@minecraft/server-ui';

const WRITABLE = { clientWritable: true };
const NBSP = '\u00A0';
const SLIDER_SETTLE_TICKS = 10;
const BUSY_RETRIES = 20;
const BUSY_RETRY_TICKS = 10;

const plain = (text) => String(text).replace(/§./g, '').replace(/\s*\n\s*/g, ' ');
const rich = (text) => String(text).replace(/(§.) /g, `$1${NBSP}`).replace(/ (?=§)/g, NBSP);

function debounce(callback) {
  let pending;
  return (value) => {
    if (pending !== undefined) system.clearRun(pending);
    pending = system.runTimeout(() => {
      pending = undefined;
      callback(value);
    }, SLIDER_SETTLE_TICKS);
  };
}

class Menu {
  constructor(player, title) {
    this.form = new CustomForm(player, plain(title));
    this.values = [];
    this.pressed = false;
  }

  header(text, options = {}) {
    this.form.header(plain(text), options);
    return this;
  }

  label(text) {
    this.form.label(rich(text));
    return this;
  }

  spacer() {
    this.form.spacer();
    return this;
  }

  button(text, callback, options = {}) {
    this.form.button(plain(text), () => {
      if (this.pressed) return;
      this.pressed = true;
      if (this.form.isShowing()) this.form.close();
      if (callback) system.run(callback);
    }, options);
    return this;
  }

  toggle(text, value, onChange) {
    const state = new ObservableBoolean(Boolean(value), WRITABLE);
    if (onChange) state.subscribe((on) => onChange(Boolean(on)));
    this.values.push(state);
    this.form.toggle(plain(text), state);
    return this;
  }

  textField(text, value) {
    const state = new ObservableString(String(value ?? ''), WRITABLE);
    this.values.push(state);
    this.form.textField(plain(text), state);
    return this;
  }

  slider(text, value, min, max, onChange) {
    const state = new ObservableNumber(value, WRITABLE);
    if (onChange) state.subscribe(debounce((number) => onChange(Math.round(Number(number)))));
    this.values.push(state);
    this.form.slider(plain(text), state, min, max, { step: 1 });
    return this;
  }

  submit(callback, text = 'Save') {
    this.form.spacer();
    return this.button(text, () => callback(...this.values.map((state) => state.getData())));
  }

  back(callback) {
    this.form.spacer();
    return this.button('Back', callback);
  }

  async show() {
    this.form.closeButton();
    try {
      for (let attempt = 0; attempt < BUSY_RETRIES; attempt++) {
        const reason = await this.form.show();
        if (reason !== DataDrivenScreenClosedReason.UserBusy) break;
        await system.waitTicks(BUSY_RETRY_TICKS);
      }
    } catch (error) {
      if (error?.name !== 'PlayerLeftError') console.warn(`[Dragon sword] menu: ${error}`);
    }
    return this.pressed;
  }
}

export const UI = {
  menu: (player, title) => new Menu(player, title),
};