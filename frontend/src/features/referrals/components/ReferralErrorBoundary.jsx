/**
 * @file Localized error boundary for the referral tree views.
 * Keeps a render error inside a node from white-screening the whole page —
 * it degrades to a small inline fallback with a retry instead.
 */
import { Component } from 'react';
import { ErrorState } from '@/components/system';

export default class ReferralErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    // eslint-disable-next-line no-console
    console.error('Referral view crashed:', error, info);
  }

  handleReset = () => this.setState({ hasError: false });

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback;
      return (
        <ErrorState
          compact
          title="Something went wrong displaying your network."
          onRetry={this.handleReset}
        />
      );
    }
    return this.props.children;
  }
}
