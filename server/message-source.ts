// Internal context sometimes needs the model's `user` role. Track its origin by
// identity: no private metadata on the wire and no guessing from user text.
const internalMessages = new WeakSet<object>()

export function markInternalMessage<T extends object>(message: T): T {
  internalMessages.add(message)
  return message
}

export function isInternalMessage(message: object): boolean {
  return internalMessages.has(message)
}
