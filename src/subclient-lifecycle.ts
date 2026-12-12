import type { KiroACPLanguageModel } from "./kiro-acp-model"

const observers = new WeakMap<KiroACPLanguageModel, (active: boolean) => void>()

export function observeSubClients(model: KiroACPLanguageModel, observer: (active: boolean) => void): void {
  observers.set(model, observer)
}

export function subClientsChanged(model: KiroACPLanguageModel, active: boolean): void {
  observers.get(model)?.(active)
}
