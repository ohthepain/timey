import { memo } from 'react';

interface LadderProps {
  values: number[];
  currentValue: number;
  onSelectValue?: (value: number) => void;
}

function LadderComponent({ values, currentValue, onSelectValue }: LadderProps) {
  if (!onSelectValue) {
    const grades = currentValue > values[values.length - 1] ? [...values, currentValue] : values;
    return (
      <div className="grades">
        {grades.map((grade) => (
          <span key={grade} aria-current={currentValue === grade}>
            {grade}
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className="tempo-ladder">
      {values.map((tempo) => (
        <button key={tempo} aria-pressed={tempo === currentValue} onClick={() => onSelectValue(tempo)}>
          {tempo}
        </button>
      ))}
    </div>
  );
}

export const Ladder = memo(LadderComponent);
