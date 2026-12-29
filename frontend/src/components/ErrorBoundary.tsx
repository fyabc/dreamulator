/**
 * ErrorBoundary — catches render errors and shows a fallback UI.
 *
 * Wrap around any component that may throw (e.g. WebGL Canvases, data-heavy
 * pages) to prevent the entire app from going blank on a single crash.
 */

import { Component, type ReactNode } from 'react'
import i18n from '../i18n'

interface Props {
  children: ReactNode
  /** Optional custom message shown to the user. */
  message?: string
  /** Route changes clear the failure without remounting healthy workspaces. */
  route?: string
}

interface State {
  hasError: boolean
  route?: string
}

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, route: props.route }
  }

  static getDerivedStateFromProps(props: Props, state: State) {
    return props.route !== state.route ? { hasError: false, route: props.route } : null
  }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  componentDidCatch(error: Error) {
    console.error('[ErrorBoundary] Caught render error:', error)
  }

  handleRetry = () => {
    // React.lazy caches rejected imports. Reload the document to obtain
    // the current deployment's chunk URLs, only after an explicit click.
    if (this.props.route) return window.location.reload()
    this.setState({ hasError: false })
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex items-center justify-center h-full min-h-[300px]">
          <div role="alert" className="glass-panel p-6 text-center max-w-sm">
            <p className="text-red-400 font-semibold mb-2">{i18n.t(this.props.route ? 'error.pageFailed' : 'error.renderError')}</p>
            <p className="text-gray-400 text-sm mb-4">
              {this.props.message ?? i18n.t(this.props.route ? 'error.pageRecovery' : 'error.fallbackMessage')}
            </p>
            <button
              onClick={this.handleRetry}
              className="px-4 py-2 text-sm rounded bg-space-surface text-gray-300 hover:text-neon-cyan border border-space-border hover:border-neon-cyan/30 transition-colors"
            >
              {i18n.t(this.props.route ? 'error.reloadPage' : 'action.retry')}
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
