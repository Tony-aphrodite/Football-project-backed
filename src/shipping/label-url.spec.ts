import { publicLabelUrl } from './label-url';
import { toOrderPublic } from '../orders/entities/order.entity';

describe('label link', () => {
  const link = 'https://melhorenvio.com.br/portal/imprimir/abc123';

  it('opens without a Melhor Envio login', () => {
    expect(publicLabelUrl(link)).toBe(`${link}?public=true`);
  });

  it('is not changed twice', () => {
    expect(publicLabelUrl(`${link}?public=true`)).toBe(`${link}?public=true`);
  });

  it('leaves a missing link missing', () => {
    expect(publicLabelUrl(undefined)).toBeUndefined();
    expect(publicLabelUrl('')).toBe('');
  });

  it('fixes links saved before, when the order is shown', () => {
    const order = toOrderPublic({ shippingLabelUrl: link } as never);
    expect(order.shippingLabelUrl).toBe(`${link}?public=true`);
  });
});
