export { showTimeyStep } from '../../scripts/factory-ui/tutorial-guide.js';

declare global {
  interface Window {
    closeLiveGuide?: () => void;
  }
}
