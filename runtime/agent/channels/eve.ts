import { timingSafeEqual } from 'node:crypto';
import { eveChannel } from 'eve/channels/eve';
export default eveChannel({
    auth: async (request: Request) => {
        const expected = process.env.EVE_RUNTIME_TOKEN;
        if (!expected || expected.length < 32)
            throw new Error('EVE_RUNTIME_TOKEN requires at least 32 characters');
        const actual = request.headers.get('authorization') ?? '';
        const want = `Bearer ${expected}`;
        if (Buffer.byteLength(actual) !== Buffer.byteLength(want) || !timingSafeEqual(Buffer.from(actual), Buffer.from(want)))
            return null;
        return {
            attributes: {}, authenticator: 'xentropy-server', principalId: 'xentropy-server', principalType: 'service'
        };
    }
});
