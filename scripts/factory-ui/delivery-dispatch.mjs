import { isGitHubRead } from './github-cli.mjs';
import { StrategyProvider } from './strategy-provider.mjs';

function trackDispatch(dispatch) {
  return async (write, operation) => {
    let issued = false;
    try {
      return await dispatch(
        () => {
          issued = true;
          return write();
        },
        operation === 'POST /repos/pulls' ? 'GitHub PR creation' : operation
      );
    } catch (error) {
      if (!issued) error.deliveryNotDispatched = true;
      throw error;
    }
  };
}

function protectedProvider(provider, dispatch) {
  const guarded = Object.create(provider);
  if (provider.gh === StrategyProvider.prototype.gh) {
    guarded.dispatchWrite = dispatch;
    return guarded;
  }
  guarded.gh = (args, output) => {
    const invoke = () => provider.gh(args, output);
    return isGitHubRead(args) ? invoke() : dispatch(invoke, 'GitHub ' + args[1]);
  };
  guarded.publish = (...args) => dispatch(() => provider.publish(...args), 'GitHub PR creation');
  guarded.merge = (number, head, settings) =>
    provider.merge(number, head, {
      ...settings,
      async beforeMerge() {
        await settings.beforeMerge();
        await dispatch(() => {}, 'GitHub merge');
      },
    });
  return guarded;
}

export function protectDeliveryWrites(options, authorize) {
  const dispatch = trackDispatch(authorize);
  return {
    ...options,
    provider: protectedProvider(options.provider, dispatch),
    execute(input) {
      const invoke = () => options.execute(input);
      return input.command === 'git' && input.args[0] === 'push' ? dispatch(invoke, 'Git push') : invoke();
    },
  };
}
