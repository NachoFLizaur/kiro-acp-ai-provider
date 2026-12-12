import type { SessionConfigOption, ACPSession } from "../../src/index"

declare const session: ACPSession
const options: SessionConfigOption[] | undefined = session.configOptions
void options
