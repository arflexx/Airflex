import { render, screen } from '@testing-library/react';
import Loading from './loading';

describe('Wallet loading page', () => {
  it('renders without errors', () => {
    expect(() => render(<Loading />)).not.toThrow();
  });

  it('renders the wallet skeleton content', () => {
    render(<Loading />);

    const skeleton = screen.queryByTestId(/skeleton/i);
    const status = screen.queryByRole('status');

    expect(skeleton ?? status).toBeInTheDocument();
  });
});