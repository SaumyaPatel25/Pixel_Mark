import { bootMonkfeed, shutdownMonkfeed } from '@/lib/monkfeed';

export const syncMonkfeedLogin = (_user?: any) => {
  if (typeof window !== 'undefined') {
    void bootMonkfeed();
    window.dispatchEvent(new CustomEvent('monkfeed:login', { detail: _user }));
  }
};

export const syncMonkfeedLogout = () => {
  if (typeof window !== 'undefined') {
    shutdownMonkfeed();
    window.dispatchEvent(new CustomEvent('monkfeed:logout'));
  }
};

export const syncMonkFeedLogin = syncMonkfeedLogin;
export const syncMonkFeedLogout = syncMonkfeedLogout;
