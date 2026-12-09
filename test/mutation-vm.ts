// Synthetic DOM in Node VM, NOT browser/visual verification. Runs the shipped script.
import vm from 'node:vm';
import fs from 'node:fs';
export class Element {
  tagName: string; children: Element[] = []; parentNode?: Element; dataset: Record<string, string> = {}; attrs: Record<string, string> = {};
  private text = '';
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; this.children.forEach(c => c.parentNode = undefined); this.children = []; }
  className = ''; disabled = false; hidden = false; value = ''; name = ''; type = ''; id = ''; method = 'post'; action = '';
  listeners: Record<string, Function> = {}; private html = ''; content: any;
  get innerHTML() { return this.html; }
  set innerHTML(value: string) {
    this.html = value;
    if (this.tagName === 'TEMPLATE') {
      // Deliberately small synthetic fragment parser, not a browser HTML parser.
      const match = value.match(/^<section id="([^"]+)" data-access-preview="([^"]+)">([\s\S]*)<\/section>$/);
      const nodes: Element[] = [];
      if (match && (value.match(/<section\b/g) || []).length === 1) {
        const next = new Element('section'); next.id = match[1]; next.setAttribute('data-access-preview', match[2]); next.textContent = match[3];
        if (match[3].includes('<table')) next.appendChild(new Element('table'));
        if (match[3].includes('<script')) next.appendChild(new Element('script'));
        nodes.push(next);
      }
      this.content = { firstElementChild: nodes[0] || null, children: nodes };
    }
  }
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); }
  get nextSibling(): Element | null { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  get nextElementSibling(): Element | null { return this.nextSibling; }
  get previousElementSibling(): Element | null { return this.parentNode?.children[this.parentNode.children.indexOf(this) - 1] || null; }
  appendChild(child: Element) { if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1); this.children.push(child); child.parentNode = this; return child; }
  insertBefore(child: Element, before: Element | null) { if (!before) return this.appendChild(child); if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1); this.children.splice(this.children.indexOf(before), 0, child); child.parentNode = this; return child; }
  removeChild(child: Element) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = undefined; return child; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  hasAttribute(k: string) { return k in this.attrs; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  addEventListener(k: string, fn: Function) { this.listeners[k] = fn; }
  querySelectorAll(selector: string): Element[] { const all = this.children.flatMap(c => [c, ...c.querySelectorAll('*')]); return all.filter(c => selector === '*' || (selector === 'table' && c.tagName === 'TABLE') || (selector === 'script' && c.tagName === 'SCRIPT') || (selector === 'button' && c.tagName === 'BUTTON') || (selector === '[data-save-status]' && c.hasAttribute('data-save-status')) || (selector === '[name=dir]' && c.name === 'dir') || (selector === 'form[action$="/move"]' && c.action.endsWith('/move')) || (selector === 'input[name="keys"]' && c.name === 'keys')); }
  querySelector(s: string) { return this.querySelectorAll(s)[0] || null; }
  closest(s: string): Element | null { return this.tagName.toLowerCase() === s ? this : this.parentNode?.closest(s) || null; }
  replaceWith(next: Element) { const p = this.parentNode!; p.insertBefore(next, this); p.children.splice(p.children.indexOf(this), 1); this.parentNode = undefined; }
}
export function clientHarness(fetcher: Function) {
  const body = new Element('body'), list = body.appendChild(new Element('ul')); list.id = 'groupList';
  const form = body.appendChild(new Element('form')); form.action = 'http://local/admin/app-groups/reorder'; form.hidden = true;
  const listeners: Record<string, Function> = {}; let uuid = 0;
  const document = { body, addEventListener(k: string, fn: Function) { listeners[k] = fn; }, createElement(tag: string) { return new Element(tag); }, getElementById(id: string) { return [body, ...body.querySelectorAll('*')].find(e => e.id === id) || null; }, querySelectorAll(s: string) { return s === '#groupList > li' ? list.children : body.querySelectorAll(s); } };
  class FormData { rows: [string, string][]; constructor(f: Element) { this.rows = f.querySelectorAll('*').filter(e => e.name && !e.disabled).map(e => [e.name, e.value]); } [Symbol.iterator]() { return this.rows[Symbol.iterator](); } }
  const context = vm.createContext({ document, location: { href: 'http://local/', origin: 'http://local' }, URL, URLSearchParams, FormData, AbortController, fetch: fetcher, setTimeout, clearTimeout, window: { fetch: fetcher, AbortController, crypto: { randomUUID: () => `key-${++uuid}` }, addEventListener() {} } });
  vm.runInContext(fs.readFileSync('public/admin-mutations.js', 'utf8'), context);
  function submit(f = form) { const event = { target: f, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; const done = listeners.submit(event); return { event, done }; }
  function order(keys: string[]) { keys.forEach(key => { let row = list.children.find(r => r.dataset.key === key); if (!row) { row = new Element('li'); row.dataset.key = key; row.setAttribute('data-key', key); } list.appendChild(row); }); form.children = []; keys.forEach(key => { const input = form.appendChild(new Element('input')); input.name = 'keys'; input.value = key; }); }
  form.id = 'reorderForm';
  let dragged: Promise<unknown> | undefined;
  (form as any).requestSubmit = () => { dragged = submit().done; };
  const sortable = { create: (_list: Element, options: any) => { (context as any).dragEnd = options.onEnd; } };
  (context as any).Sortable = sortable; (context as any).window.Sortable = sortable;
  const dragScript = Array.from(fs.readFileSync('views/admin/app-groups.ejs', 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)).find(m => m[1].includes('Sortable.create'))![1];
  vm.runInContext(dragScript, context);
  function drag(keys: string[]) { order(keys); (context as any).dragEnd.call({ toArray: () => list.children.map(row => row.dataset.key) }, { oldIndex: 0, newIndex: 1 }); return dragged; }
  return { body, list, form, document, context, submit, order, drag, status: () => [body, ...body.querySelectorAll('*')].find(e => e.hasAttribute('data-save-status')) };
}
export const response = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
export function deferred<T = any>() { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
export const tick = () => new Promise(r => setTimeout(r, 0));
