import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

/** Gift links retired for the email page (#3514); links already shared land there. */
export const load: PageLoad = () => {
	redirect(307, '/gift');
};
