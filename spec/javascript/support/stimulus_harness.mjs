// Runs a real Stimulus controller from app/javascript/controllers in a vm
// context with a small fake DOM: enough elements, selectors and events for the
// browse-page controllers (content-preview, toggle-button, ...), no layout and no
// HTML parser. Imports are stripped and each one is supplied in `extraGlobals`,
// like the video player harness does.
import fs from "node:fs"
import vm from "node:vm"

const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())

// Compound selectors only: tag, .class and [attr] / [attr=value] / [attr='value'],
// with comma-separated alternatives. No descendant combinators.
function parseSelector(selector) {
  return selector.split(",").map((part) => {
    const tokens = part.trim().match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/gi) || []
    return tokens.map((token) => {
      if (token.startsWith(".")) return (el) => el.classList.contains(token.slice(1))
      if (token.startsWith("[")) {
        const [, name, value] = token.match(/^\[([\w-]+)(?:=['"]?([^'"\]]*)['"]?)?\]$/)
        return (el) => value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value
      }
      return (el) => el.tagName === token.toUpperCase()
    })
  })
}

const matches = (el, selector) => parseSelector(selector).some((tests) => tests.every((test) => test(el)))

export class FakeElement extends EventTarget {
  constructor(tag, { connected = false } = {}) {
    super()
    this.tagName = tag.toUpperCase()
    this.parent = null
    this.children = []
    this.dataset = {}
    this.attributes = new Map()
    this.style = {}
    this.hidden = false
    this.textContent = ""
    this.innerHTML = ""
    this.rootConnected = connected
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    this.focused = false
    const classes = new Set()
    this.classList = {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : force
        on ? classes.add(name) : classes.delete(name)
        return on
      }
    }
    Object.defineProperty(this, "className", {
      get: () => [...classes].join(" "),
      set: (value) => { classes.clear(); String(value).split(/\s+/).filter(Boolean).forEach((n) => classes.add(n)) }
    })
  }

  setAttribute(name, value) {
    if (name.startsWith("data-")) this.dataset[camel(name.slice(5))] = String(value)
    else if (name === "class") this.className = value
    else this.attributes.set(name, String(value))
  }

  getAttribute(name) {
    if (name.startsWith("data-")) return this.dataset[camel(name.slice(5))] ?? null
    if (name === "class") return this.className
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name) { return this.getAttribute(name) !== null }

  append(...nodes) {
    for (const node of nodes) {
      node.parent?.removeChild(node)
      node.parent = this
      this.children.push(node)
    }
  }

  removeChild(node) {
    this.children = this.children.filter((child) => child !== node)
    node.parent = null
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) this.removeChild(child)
    this.append(...nodes)
  }

  get parentElement() { return this.parent }

  get isConnected() {
    let node = this
    while (node.parent) node = node.parent
    return node.rootConnected
  }

  contains(node) {
    for (let current = node; current; current = current.parent) if (current === this) return true
    return false
  }

  *descendants() {
    for (const child of this.children) {
      yield child
      yield* child.descendants()
    }
  }

  querySelector(selector) {
    for (const node of this.descendants()) if (matches(node, selector)) return node
    return null
  }

  querySelectorAll(selector) {
    return [...this.descendants()].filter((node) => matches(node, selector))
  }

  closest(selector) {
    for (let node = this; node; node = node.parent) if (matches(node, selector)) return node
    return null
  }

  getBoundingClientRect() { return { ...this.rect } }

  // Elements built with element() have no ownerDocument: find the document
  // through the tree so document.activeElement follows focus for them too.
  focus() {
    this.focused = true
    let root = this
    while (root.parent) root = root.parent
    const doc = this.ownerDocument || (root.documentElement ? root : null)
    if (doc) doc.activeElement = this
  }

  // A bubbling event also reaches every ancestor, with `target` kept on the
  // element it was dispatched on (delegated listeners read it).
  dispatchEvent(event) {
    if (!event.bubbles) return super.dispatchEvent(event)
    Object.defineProperty(event, "target", { value: this, configurable: true })
    let result = true
    for (let node = this; node; node = node.parent) {
      result = EventTarget.prototype.dispatchEvent.call(node, event) && result
    }
    return result
  }
}

export function element(tag, { className = "", data = {}, attrs = {}, text = "", children = [] } = {}) {
  const el = new FakeElement(tag)
  el.className = className
  Object.entries(data).forEach(([key, value]) => { el.dataset[key] = String(value) })
  Object.entries(attrs).forEach(([key, value]) => el.setAttribute(key, value))
  el.textContent = text
  el.append(...children)
  return el
}

// Settles chains of already-resolved promises (fetch, text(), json()).
export const settle = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve))
}

export function pageshow({ persisted }) {
  const event = new Event("pageshow")
  Object.defineProperty(event, "persisted", { value: persisted })
  return event
}

export function loadController(file, { exportName, extraGlobals = {}, sheet = false, parseFragment } = {}) {
  const document = new FakeElement("#document", { connected: true })
  document.documentElement = new FakeElement("html")
  document.documentElement.clientWidth = 1440
  document.body = new FakeElement("body")
  document.documentElement.append(document.body)
  document.append(document.documentElement)
  document.activeElement = document.body
  document.createElement = (tag) => {
    if (tag === "template") {
      const template = { innerHTML: "" }
      template.content = { querySelector: () => parseFragment?.(template.innerHTML) ?? null }
      return template
    }
    const el = new FakeElement(tag)
    el.ownerDocument = document
    return el
  }
  const csrf = { content: "csrf-token" }
  const baseQuery = document.querySelector.bind(document)
  document.querySelector = (selector) => selector.includes("csrf-token") ? csrf : baseQuery(selector)

  const window = new EventTarget()
  window.innerHeight = 1000
  window.matchMedia = () => ({ matches: sheet })

  const harness = {
    requests: [],
    respond: async () => ({ ok: true, status: 200, redirected: false, text: async () => "", json: async () => ({}) })
  }
  const fetch = (url, options = {}) => {
    harness.requests.push({ url, options })
    return harness.respond(url, options)
  }

  const source = fs
    .readFileSync(new URL(`../../../app/javascript/controllers/${file}`, import.meta.url), "utf8")
    .replace(/^import .*$/gm, "")
    .replace("export default class", `globalThis.${exportName} = class`)
  const context = vm.createContext({
    Controller: class Controller { constructor(element) { this.element = element } },
    CustomEvent,
    Event,
    URLSearchParams,
    clearTimeout,
    console,
    setTimeout,
    document,
    window,
    fetch,
    ...extraGlobals
  })
  vm.runInContext(source, context)

  return { Controller: context[exportName], document, window, harness }
}
