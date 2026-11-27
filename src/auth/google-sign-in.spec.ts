import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';

const IDENTITY = { sub: 'g-1', email: 'eduardo@gmail.com', emailVerified: true, name: 'Eduardo' };

// Only the Google check and the user lookups matter here; the session is the user itself.
function signIn(found: { byGoogle?: object; byEmail?: object }, identity: object = IDENTITY) {
  const users = {
    findByGoogleSub: jest.fn().mockResolvedValue(found.byGoogle),
    findByEmail: jest.fn().mockResolvedValue(found.byEmail),
    attachGoogle: jest.fn(async (userId: string, googleSub: string) => ({ userId, googleSub })),
    create: jest.fn(async (input: object) => ({ userId: 'new', ...input })),
  };
  const google = { verifyIdToken: jest.fn().mockResolvedValue(identity) };
  const none = {} as never;
  const svc = new AuthService(users as never, none, google as never, none, none, none, none, none, none, none);
  (svc as unknown as { issueOrChallenge: (u: unknown) => Promise<unknown> }).issueOrChallenge = async (u) => u;
  return { result: svc.signInWithGoogle('token', 'android'), users };
}

describe('Google sign-in', () => {
  it('enters the account already linked to the Google identity', async () => {
    const { result, users } = signIn({ byGoogle: { userId: 'u1', googleSub: 'g-1' } });
    await expect(result).resolves.toMatchObject({ userId: 'u1' });
    expect(users.attachGoogle).not.toHaveBeenCalled();
    expect(users.create).not.toHaveBeenCalled();
  });

  it('joins the e-mail account of the same verified address', async () => {
    const { result, users } = signIn({ byEmail: { userId: 'u2', email: 'eduardo@gmail.com' } });
    await expect(result).resolves.toMatchObject({ userId: 'u2', googleSub: 'g-1' });
    expect(users.attachGoogle).toHaveBeenCalledWith('u2', 'g-1');
    expect(users.create).not.toHaveBeenCalled();
  });

  it('creates an account when the address is new', async () => {
    const { result, users } = signIn({});
    await expect(result).resolves.toMatchObject({ userId: 'new', email: 'eduardo@gmail.com', googleSub: 'g-1' });
    expect(users.attachGoogle).not.toHaveBeenCalled();
  });

  it('never joins an account through an unverified address', async () => {
    const { result, users } = signIn({ byEmail: { userId: 'u2' } }, { ...IDENTITY, emailVerified: false });
    await expect(result).resolves.toMatchObject({ userId: 'new', email: undefined, googleSub: 'g-1' });
    expect(users.findByEmail).not.toHaveBeenCalled();
    expect(users.attachGoogle).not.toHaveBeenCalled();
  });
});

describe('UsersService.attachGoogle', () => {
  function usersWith(user: object) {
    const db = {
      tableName: 't',
      get: jest.fn().mockResolvedValue({ PK: 'USER#u2', SK: 'PROFILE', userId: 'u2', ...user }),
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    const none = {} as never;
    return { svc: new UsersService(db as never, none, none), db };
  }

  it('writes the Google identity and its lookup row together', async () => {
    const { svc, db } = usersWith({});
    await expect(svc.attachGoogle('u2', 'g-1')).resolves.toMatchObject({ userId: 'u2', googleSub: 'g-1' });
    const [update, put] = db.transactWrite.mock.calls[0][0];
    expect(update.Update.ConditionExpression).toBe('attribute_not_exists(googleSub)');
    expect(put.Put.Item).toMatchObject({ PK: 'LOOKUP#GOOGLE#g-1', userId: 'u2' });
  });

  it('refuses to swap in a different Google identity', async () => {
    const { svc, db } = usersWith({ googleSub: 'g-other' });
    await expect(svc.attachGoogle('u2', 'g-1')).rejects.toThrow('outra conta Google');
    expect(db.transactWrite).not.toHaveBeenCalled();
  });
});
