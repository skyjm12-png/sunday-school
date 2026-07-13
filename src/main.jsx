import { StrictMode, Component } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'

class ErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(e) { return { error: e }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: '2rem', fontFamily: 'sans-serif', color: '#1e293b' }}>
        <h2 style={{ color: '#dc2626' }}>앱 오류가 발생했습니다</h2>
        <p style={{ color: '#475569', marginBottom: '1rem' }}>
          아래 메시지를 캡처해서 전달해 주세요.
        </p>
        <pre style={{
          background: '#f1f5f9', padding: '1rem', borderRadius: '8px',
          fontSize: '12px', whiteSpace: 'pre-wrap', wordBreak: 'break-all'
        }}>
          {this.state.error.toString()}
          {'\n\n'}
          {this.state.error.stack}
        </pre>
      </div>
    );
  }
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
