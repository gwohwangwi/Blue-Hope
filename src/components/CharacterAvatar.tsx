import { useState } from 'react';
import type { CharacterProfile } from '../shared/types.ts';

interface CharacterAvatarProps {
  character: Pick<
    CharacterProfile,
    'displayName' | 'avatarUrl' | 'avatarZoom' | 'monogram' | 'accentTint'
  >;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<CharacterAvatarProps['size']>, string> = {
  sm: 'w-9 h-9 text-xs rounded-lg',
  md: 'w-11 h-11 text-sm rounded-xl',
  lg: 'w-14 h-14 text-base rounded-xl',
  xl: 'w-20 h-20 text-xl rounded-2xl',
};

export function CharacterAvatar({
  character,
  size = 'md',
  className = '',
}: CharacterAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);

  const showImg = Boolean(character.avatarUrl) && !imgFailed;

  return (
    <div
      className={`relative overflow-hidden shrink-0 border border-[#E2E8F0] flex items-center justify-center select-none ${SIZE_CLASSES[size]} ${className}`}
      style={{ backgroundColor: character.accentTint || '#EAF2F6' }}
      aria-label={character.displayName}
    >
      {showImg ? (
        <img
          src={character.avatarUrl}
          alt={`Chân dung ${character.displayName}`}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className={`w-full h-full object-cover object-top ${
            character.avatarZoom ? 'scale-[1.12]' : ''
          }`}
        />
      ) : (
        <span className="font-serif font-semibold tracking-tight text-[#1D5B79]">
          {character.monogram}
        </span>
      )}
    </div>
  );
}
