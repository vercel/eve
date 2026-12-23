export interface LiveChannelStateHandle {
  readonly getState: () => unknown;
  readonly persist: () => void;
}

const liveChannelStates = new WeakMap<object, LiveChannelStateHandle>();

export function withLiveChannelState<TChannel extends object>(
  channel: TChannel,
  handle: LiveChannelStateHandle,
): TChannel {
  liveChannelStates.set(channel, handle);
  return channel;
}

export function getLiveChannelState(channel: object): LiveChannelStateHandle | undefined {
  return liveChannelStates.get(channel);
}
