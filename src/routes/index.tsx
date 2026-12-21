import { createFileRoute, Link } from '@tanstack/react-router';
import { FiArrowDown, FiArrowRight, FiActivity, FiHeadphones, FiMusic } from 'react-icons/fi';
import { TimingDemo } from '~/components/TimingDemo';

export const Route = createFileRoute('/')({
  component: Home,
});

function Home() {
  return (
    <main className="home-main">
      <div className="home-hero">
        <div className="intro">
          <p className="eyebrow">The groove trainer for drummers and musicians.</p>
          <h1 className="hero-title">
            Better time. <span className="hero-accent">Better groove.</span>
          </h1>
          <p className="hero-summary">
            Develop your internal sense of time and subdivision with real-time visual feedback as you play.
          </p>
          <div className="actions">
            <Link className="practice-link" to="/methods">
              Start practising <FiArrowRight />
            </Link>
            <a className="setup-link" href="#how-it-works">
              How it works <FiArrowDown />
            </a>
          </div>
        </div>
        <TimingDemo />
      </div>
      <section className="steps" id="how-it-works" aria-label="How it works">
        {[
          {
            Icon: FiHeadphones,
            title: 'Connect your kit',
            text: 'Select your electronic drums in MIDI settings using a Web MIDI browser.',
          },
          {
            Icon: FiMusic,
            title: 'Choose an exercise',
            text: 'Pick a pattern and set a tempo that gives you room to feel each subdivision.',
          },
          {
            Icon: FiActivity,
            title: 'Watch your timing',
            text: 'See how early or late each hit lands. Aim for the centre, then explore the pocket.',
          },
        ].map(({ Icon, title, text }) => (
          <article key={title} className="step">
            <Icon aria-hidden="true" />
            <div>
              <h2>{title}</h2>
              <p>{text}</p>
            </div>
          </article>
        ))}
      </section>
    </main>
  );
}
