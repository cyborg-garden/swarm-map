// @vitest-environment node
//
// What a person types on the page of an agent on Colibri in place of an id: a
// handle for an account, and a web link for a channel. Both are read by plain
// parsing. Every name, account and address here is made up.
import { describe, expect, it } from 'vitest'
import { isColibriChannel } from '../channels.ts'
import { channelFromLink, COLIBRI_LINK_HOSTS, colibriHandle } from '../colibri-typed.ts'

describe('a handle, as it is typed', () => {
  it('takes a name of two or more labels that ends in a real top-level name', () => {
    for (const handle of ['name.example.com', 'a.bc', 'bot-1.garden.example.org', 'xn--bcher-kva.example.com', '1name.2name.com', `${'a'.repeat(63)}.example.com`]) {
      expect([handle, colibriHandle(handle)]).toEqual([handle, handle])
    }
  })

  it('writes upper case as lower case', () => {
    expect(colibriHandle('Name.Example.COM')).toBe('name.example.com')
  })

  it('takes one @ in front off, and the space around it', () => {
    expect(colibriHandle('@name.example.com')).toBe('name.example.com')
    expect(colibriHandle('  @name.example.com \n')).toBe('name.example.com')
    expect(colibriHandle('@@name.example.com')).toBeUndefined()
    expect(colibriHandle('@')).toBeUndefined()
  })

  it('refuses an address written as numbers, of either family and however it is written', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '8.8.8.8', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '::1', '[::1]', 'fe80::1', '::ffff:10.0.0.1', '8.8.8.8.8']) {
      expect([ip, colibriHandle(ip)]).toEqual([ip, undefined])
    }
  })

  it('refuses a single label, and a name whose last label is not for handles', () => {
    for (const name of ['localhost', 'name', 'com', 'name.localhost', 'name.local', 'name.internal', 'name.invalid', 'name.example', 'name.test', 'name.onion', 'name.arpa', 'name.alt', 'name.c0m.1x']) {
      expect([name, colibriHandle(name)]).toEqual([name, undefined])
    }
  })

  it('refuses a name or a label that is too long, an empty label, and a hyphen at an edge', () => {
    const most = `${Array.from({ length: 50 }, () => 'abcd').join('.')}.com`
    const long = `a${most}`
    expect([most.length, long.length]).toEqual([253, 254])
    for (const name of [long, `${'a'.repeat(64)}.example.com`, 'name..example.com', '.name.example.com', '-name.example.com', 'name-.example.com', 'name.example.-com', '']) {
      expect([name, colibriHandle(name)]).toEqual([name, undefined])
    }
    expect(colibriHandle(most)).toBe(most)
  })

  it('refuses a path, a port, a user, a query or a scheme around the name', () => {
    for (const name of [
      'name.example.com/xrpc', 'name.example.com/.well-known/atproto-did', 'name.example.com:8080', 'user@name.example.com', 'user:pass@name.example.com',
      'name.example.com?x=1', 'name.example.com#x', 'https://name.example.com', 'at://name.example.com', '//name.example.com', 'name.example.com\\@inside.example.com',
      'name.example.com%2f..', 'name.example.com inside.example.com', 'name.example.com\tx', 'name.example.com\u0000', 'name_one.example.com', 'did:web:name.example.com',
    ]) {
      expect([name, colibriHandle(name)]).toEqual([name, undefined])
    }
  })

  it('refuses letters that only look like the plain ones, and never folds one into a plain letter', () => {
    // Cyrillic а and е, a full-width n, a dotless ı, and the Kelvin sign, which lower-cases to a plain k.
    for (const name of ['nаme.example.com', 'namе.example.com', 'ｎame.example.com', 'naıme.example.com', 'Kname.example.com', 'name.example.com。', 'name。example。com', 'näme.example.com', 'name.example.cоm']) {
      expect([name, colibriHandle(name)]).toEqual([name, undefined])
    }
  })

  it('refuses a dot at the end', () => {
    expect(colibriHandle('name.example.com.')).toBeUndefined()
    expect(colibriHandle('@name.example.com.')).toBeUndefined()
  })
})

// Colibri builds the address of a channel, and of a message in it, from the community's account,
// the channel's space type and the key of its space. Written out here as its web client has them
// (colibri.social at 693311a): packages/app/src/shell/layers.ts, `channelPath` and `messagePath`;
// packages/lib/src/protocol/client-origin.ts, `CLIENT_ORIGIN`; packages/app/src/native/deep-links.ts,
// `APP_HOSTS`; and the reference a channel has, packages/lib/src/protocol/space-ref.ts, `spaceUri`.
const CLIENT_ORIGIN = 'https://colibri.social'
const APP_HOSTS = ['colibri.social', 'spaces.colibri.social']
const TEXT_CHANNEL_TYPE = 'social.colibri.beta.channel.text'
const segment = (value: string): string => encodeURIComponent(value)
type Target = { space: string; channel: string; channelType?: string }
const channelPath = (target: Target): string => `/app/c/${target.space}/${target.channelType ?? TEXT_CHANNEL_TYPE}/${segment(target.channel)}`
const messagePath = (target: Target & { rkey: string }): string => `${channelPath(target)}/m/${segment(target.rkey)}`
const spaceUri = (authority: string, type: string, skey: string): string => `at:space/${authority}/${type}/${skey}`

const COMMUNITY = 'did:plc:orgoorgoorgoorgoorgoorgo'
const GENERAL: Target = { space: COMMUNITY, channel: 'general', channelType: TEXT_CHANNEL_TYPE }
const GENERAL_REF = spaceUri(COMMUNITY, TEXT_CHANNEL_TYPE, 'general')

describe('a link to a channel on Colibri', () => {
  it('reads the channel reference out of the address Colibri gives a channel, on each host it serves the app from', () => {
    expect(COLIBRI_LINK_HOSTS).toEqual(APP_HOSTS)
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath(GENERAL)}`)).toBe(GENERAL_REF)
    for (const host of APP_HOSTS) expect(channelFromLink(`https://${host}${channelPath(GENERAL)}`)).toBe(GENERAL_REF)
    // A channel made without a type in the route is a text channel, as Colibri writes it.
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath({ space: COMMUNITY, channel: 'general' })}`)).toBe(GENERAL_REF)
  })

  it('reads a channel of another kind, a key as Colibri makes them, and a community that is a did:web', () => {
    const voice = { space: COMMUNITY, channel: '3mabcde2fgh2k', channelType: 'social.colibri.beta.channel.voice' }
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath(voice)}`)).toBe(spaceUri(COMMUNITY, voice.channelType, voice.channel))
    const web = { space: 'did:web:community.example.com', channel: 'a.b_c~d-e', channelType: TEXT_CHANNEL_TYPE }
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath(web)}`)).toBe(spaceUri(web.space, TEXT_CHANNEL_TYPE, web.channel))
  })

  it('reads the channel out of a link to one message in it, and takes a slash at the end', () => {
    expect(channelFromLink(`${CLIENT_ORIGIN}${messagePath({ ...GENERAL, rkey: '3mabcde2fgh2k' })}`)).toBe(GENERAL_REF)
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath(GENERAL)}/`)).toBe(GENERAL_REF)
    expect(channelFromLink(`  ${CLIENT_ORIGIN}${channelPath(GENERAL)}\n`)).toBe(GENERAL_REF)
    expect(channelFromLink(`HTTPS://Colibri.Social${channelPath(GENERAL)}`)).toBe(GENERAL_REF)
  })

  it('writes a key that the address holds encoded as the key itself', () => {
    const colon = { ...GENERAL, channel: 'a:b' }
    expect(channelPath(colon)).toContain('a%3Ab')
    expect(channelFromLink(`${CLIENT_ORIGIN}${channelPath(colon)}`)).toBe(spaceUri(COMMUNITY, TEXT_CHANNEL_TYPE, 'a:b'))
  })

  it('what it reads is always a reference the launcher takes', () => {
    for (const link of [`${CLIENT_ORIGIN}${channelPath(GENERAL)}`, `https://spaces.colibri.social${messagePath({ ...GENERAL, rkey: 'm1' })}`]) {
      expect(isColibriChannel(channelFromLink(link) as string)).toBe(true)
    }
  })

  it('refuses any host but Colibri\'s own, a port, a user, plain http and any other scheme', () => {
    const p = channelPath(GENERAL)
    // A user in front of the host, written in two pieces so that no line here reads as a real sign-in.
    const user = `user${'@'}`
    const userAndWord = `user:word${'@'}`
    for (const link of [
      `http://colibri.social${p}`, `https://colibri.social:8443${p}`, `https://${user}colibri.social${p}`, `https://${userAndWord}colibri.social${p}`,
      `https://colibri.social.example.com${p}`, `https://notcolibri.social${p}`, `https://example.com${p}`, `https://colibri.social.${p}`, `https://app.colibri.social${p}`,
      `https://colibri.social${'@'}example.com${p}`, `https://example.com/https://colibri.social${p}`, `https://colibri.social\\${'@'}example.com${p}`, `https://127.0.0.1${p}`, `https://localhost${p}`,
      `ftp://colibri.social${p}`, `social.colibri://channel/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/general`, `//colibri.social${p}`, `colibri.social${p}`, p,
      `https://cоlibri.social${p}`,
    ]) {
      expect([link, channelFromLink(link)]).toEqual([link, undefined])
    }
  })

  it('refuses every path that is not a channel\'s or a message\'s, exactly', () => {
    const o = CLIENT_ORIGIN
    const p = channelPath(GENERAL)
    for (const link of [
      o, `${o}/`, `${o}/app`, `${o}/app/c/${COMMUNITY}`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}`, `${o}/app/c/${COMMUNITY}/manage/overview`,
      `${o}/app/c/${COMMUNITY}/manage/channel/general`, `${o}/app/invite/${COMMUNITY}/code`, `${o}/app/emoji/${COMMUNITY}/pack`, `${o}/app/settings`,
      `${o}${p}/members`, `${o}${p}/threads`, `${o}${p}/t/thread1`, `${o}${p}/t/thread1/m/m1`, `${o}${p}/m`, `${o}${p}/m/m1/more`, `${o}${p}//`, `${o}/x${p}`, `${o}/APP/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/general`,
      `${o}${p}?x=1`, `${o}${p}#x`, `${o}${p}?`, `${o}${p}#`, `${o}/app/c/../c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/general`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/general/..`,
      `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/..`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/%2e%2e`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/a%2Fb`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/a%20b`,
      `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/%zz`, `${o}/app/c/${COMMUNITY}/${TEXT_CHANNEL_TYPE}/gen eral`,
    ]) {
      expect([link, channelFromLink(link)]).toEqual([link, undefined])
    }
  })

  it('refuses a community that is not an account, and a space that is not a channel', () => {
    const o = CLIENT_ORIGIN
    for (const link of [
      `${o}/app/c/community.example.com/${TEXT_CHANNEL_TYPE}/general`, `${o}/app/c/did:plc:short/${TEXT_CHANNEL_TYPE}/general`, `${o}/app/c/did%3Aplc%3Aorgoorgoorgoorgoorgoorgo/${TEXT_CHANNEL_TYPE}/general`,
      `${o}/app/c/did:key:zabc/${TEXT_CHANNEL_TYPE}/general`, `${o}/app/c/${COMMUNITY}/social.colibri.beta.community.members/self`, `${o}/app/c/${COMMUNITY}/text/general`,
      `${o}/app/c/${COMMUNITY}/social.colibri.beta.channel/general`, `${o}/app/c/${COMMUNITY}/Social.Colibri.Beta.Channel.Text/general`, `${o}/app/c/${COMMUNITY}/com.example.channel.text/general`,
    ]) {
      expect([link, channelFromLink(link)]).toEqual([link, undefined])
    }
  })

  it('refuses a reference, an empty box and an overlong link', () => {
    for (const typed of ['', GENERAL_REF, `${CLIENT_ORIGIN}${channelPath({ ...GENERAL, channel: 'g'.repeat(700) })}`]) {
      expect([typed, channelFromLink(typed)]).toEqual([typed, undefined])
    }
  })
})
