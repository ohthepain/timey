export const closureTutorialStyles = `
#closure-tutorial {
  position: fixed;
  inset: auto 18px 18px auto;
  box-sizing: border-box;
  width: min(330px, calc(100vw - 24px));
  max-height: 48vh;
  overflow: visible;
  margin: 0;
  padding: 14px;
  border: 1px solid #6259c4;
  border-radius: 12px;
  background: #fff;
  color: #242135;
  font: 14px/1.45 system-ui, sans-serif;
  box-shadow: 0 8px 26px #201c4140;
}
#closure-tutorial h2 {
  margin: 2px 24px 8px 0;
  font: 600 18px/1.3 system-ui, sans-serif;
}
#closure-tutorial p { margin: 0 0 8px; }
#closure-tutorial .tutorial-recovery:empty,
#closure-tutorial .tutorial-results:empty { display: none; }
#closure-tutorial .tutorial-progress,
#closure-tutorial .tutorial-instruction {
  color: #42388f;
  font-weight: 600;
}
#closure-tutorial .tutorial-results {
  max-height: 23vh;
  overflow: auto;
  padding-inline-start: 20px;
}
#closure-tutorial .tutorial-actions,
#open-closure-tutorial {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 8px;
}
#open-closure-tutorial {
  position: fixed;
  z-index: 20;
  right: 12px;
  bottom: 12px;
}
#open-closure-tutorial[hidden] { display: none; }
#closure-tutorial button,
#open-closure-tutorial {
  padding: 4px 8px;
  border: 1px solid #8781ab;
  border-radius: 5px;
  background: #f3f0ff;
  color: #242135;
  cursor: pointer;
}
#closure-tutorial button:focus-visible,
#open-closure-tutorial:focus-visible {
  outline: 2px solid #473ac2;
  outline-offset: 2px;
}
#closure-tutorial .tutorial-close {
  position: absolute;
  top: 8px;
  right: 8px;
  border-color: transparent;
  background: transparent;
  font-size: 16px;
}
#closure-tutorial .tutorial-target,
#closure-tutorial .tutorial-arrow {
  position: fixed;
  pointer-events: none;
}
#closure-tutorial .tutorial-target {
  border-radius: 4px;
  outline: 3px solid #7568ee;
  outline-offset: 3px;
}
#closure-tutorial .tutorial-arrow {
  height: 2px;
  background: #7568ee;
  transform-origin: left center;
}
#closure-tutorial .tutorial-arrow::after {
  content: '';
  position: absolute;
  right: -1px;
  top: -4px;
  border-top: 5px solid transparent;
  border-bottom: 5px solid transparent;
  border-left: 9px solid #7568ee;
}
`;
