import { useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import HelpText from '../components/HelpText'
import { HelpContents } from '../components/HelpContents'
import { helpChapters, type HelpChapter } from '../components/map/helpContent'
import { isStaticMode } from '../api/mode'
import { temperatureSampleOrigins, temperatureTrialMapPath } from '../playground/temperatureDraft'
import { TutorialEntry } from '../tutorial/WorkflowTutorial'
import { TOPIC_TOURS } from '../tutorial/tutorialTopics'

function SectionContent({ section }: { section: HelpChapter }) {
  return (
    <section className="space-y-5 border-t border-space-border pt-6" aria-labelledby={section.id}>
      <h2 id={section.id} data-help-heading tabIndex={-1} className="text-xl font-semibold text-gray-100">{section.title}</h2>
      {section.entries.map(entry => (
        <div key={entry.id} className="break-words">
          <h3 id={entry.id} data-help-heading tabIndex={-1} className="mb-2 text-base font-semibold text-gray-100">{entry.title}</h3>
          <HelpText text={entry.content} />
        </div>
      ))}
    </section>
  )
}

function GettingStarted() {
  const { t } = useTranslation('help')
  const { t: tutorialT } = useTranslation('tutorial')
  const mode = isStaticMode() ? 'static' : 'local'
  const entry = mode === 'static' ? '/worlds' : '/new-world?start=heightmap'
  const steps = [
    { key: 'first', to: entry },
    { key: 'second', to: mode === 'static' ? '#region-selection' : '/worlds' },
    { key: 'third', to: '#packs' },
  ] as const

  return (
    <header>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 id="start" data-help-heading tabIndex={-1} className="atlas-page-title">{t('start.title')}</h1>
        <Link to="/license" className="atlas-text-action text-sm">{t('common:license.title')}</Link>
      </div>
      <p className="mt-3 leading-relaxed text-gray-300">{t(`start.${mode}.intro`)}</p>
      <TutorialEntry restart />
      <div className="mt-5 space-y-3 border-t border-space-border pt-4">
        <div>
          <h2 id="start-topics" data-help-heading tabIndex={-1} className="text-base font-semibold text-gray-100">{t('start.topicsTitle')}</h2>
          <p className="mt-1 text-sm leading-relaxed text-gray-300">{t('start.topicsIntro')}</p>
        </div>
        <ul className="grid gap-2 sm:grid-cols-2">
          {TOPIC_TOURS.map(tour => (
            <li key={tour} className="flex flex-col gap-1 rounded border border-space-border p-3">
              <p className="font-semibold text-gray-100">{tutorialT(`topics.${tour}.title`)}</p>
              <p className="text-sm leading-relaxed text-gray-300">{tutorialT(`topics.${tour}.summary`)}</p>
              <TutorialEntry tour={tour} />
            </li>
          ))}
        </ul>
      </div>
      <h2 id="start-steps" data-help-heading tabIndex={-1} className="mt-5 border-t border-space-border pt-4 text-base font-semibold">{t('start.stepsTitle')}</h2>
      <ol className="mt-2 list-decimal space-y-4 pl-5 marker:font-semibold marker:text-neon-cyan">
        {steps.map(({ key, to }) => (
          <li key={key} className="pl-1">
            <Link to={to} className="inline-flex min-h-8 items-center rounded font-semibold text-neon-cyan underline-offset-4 hover:underline">
              {t(`start.${mode}.${key}.action`)}
            </Link>
            <p className="text-sm leading-relaxed text-gray-300">{t(`start.${mode}.${key}.description`)}</p>
          </li>
        ))}
      </ol>
      <p className="mt-5 text-sm leading-relaxed text-gray-300">{t(`start.${mode}.backup`)}</p>
      <div className="mt-4 border-t border-space-border pt-3">
        <h2 id="start-samples" data-help-heading tabIndex={-1} className="text-base font-semibold">{t('start.samplesTitle')}</h2>
        <p className="mt-1 text-sm text-gray-300">{t('start.temperatureSamples')}</p>
        <ul className="flex flex-wrap gap-x-5">
          {Object.entries(temperatureSampleOrigins).map(([sample, origin]) => (
            <li key={sample}>
              <Link to={temperatureTrialMapPath(mode === 'local' && sample === 'earth' ? { ...origin, branch: 'climate-dev' } : origin)} className="inline-flex min-h-11 items-center rounded text-sm font-semibold text-neon-cyan underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-neon-cyan">
                {t(`start.temperatureSample.${sample}`)}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </header>
  )
}

export default function HelpPage() {
  const { t } = useTranslation('help')
  const page = useRef<HTMLDivElement>(null)
  const sections = useMemo(() => helpChapters(t), [t])
  const chapters = useMemo(() => [
    { id: 'start', title: t('start.title'), entries: [
      { id: 'start-topics', title: t('start.topicsTitle') },
      { id: 'start-steps', title: t('start.stepsTitle') },
      { id: 'start-samples', title: t('start.samplesTitle') },
    ] },
    ...sections,
  ], [t, sections])

  return (
    <div ref={page} className="h-[calc(100dvh-3.5rem)] overflow-y-auto md:h-dvh">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 pb-6 sm:px-6 lg:grid lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-10 lg:px-8 lg:pt-6">
        <HelpContents chapters={chapters} page={page} />
        <article className="w-full min-w-0 max-w-[76ch] space-y-10 pb-12 [&_[data-help-heading]]:scroll-mt-16 lg:[&_[data-help-heading]]:scroll-mt-6">
          <GettingStarted />
          {sections.map(section => <SectionContent key={section.id} section={section} />)}
        </article>
      </div>
    </div>
  )
}
